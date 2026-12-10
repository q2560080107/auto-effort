/**
 * 自检脚本（无需重启 DSH）
 * 运行：node selftest.mjs
 *
 * 用假 ctx / 假 agents / 假 llm 驱动插件真实的事件处理路径；
 * decisions.log / boot.log 写到系统临时目录，不污染插件目录里的运行时日志。
 *
 * v0.2.1 的关键路径是 `agent/inbox/inserted`（而不是 session/event）：
 * 该事件在 append 完成之后才 emit，所以 handler 里可以安全调用 model.select。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-subagent-effort-selftest-"));
process.env.DSH_SUBAGENT_EFFORT_LOG_DIR = LOG_DIR;

const mod = await import("./index.js");

const BASE_CONFIG = {
  enabled: true,
  onlySubagents: true,
  minEffort: "minimal",
  maxEffort: "max",
  fallbackEffort: "medium",
  seededScoring: true,
  seededMinChars: 16,
  log: true,
  persist: false, // 自检默认关闭持久化，保证每个用例互不影响；第 27 节专门测持久化
};

const results = [];
function check(title, ok, detail) {
  results.push({ title, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${title}${detail ? `  —  ${detail}` : ""}`);
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

/* ------------------------------------------------------------------ *
 * 假环境
 * ------------------------------------------------------------------ */
function makeCtx() {
  const listeners = new Map();
  const listenerOptions = new Map();
  const services = {};
  const disposers = [];
  return {
    services,
    listenerOptions,
    disposers,
    on(event, handler, options) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
      listenerOptions.set(event, options);
    },
    get(serviceName) {
      return services[serviceName];
    },
    // v0.5.0：Cordis effect（健康巡检用它注册可随插件卸载清理的定时器）
    effect(callback) {
      const disposer = callback();
      disposers.push(disposer);
      return disposer;
    },
    emit(event, ...args) {
      for (const handler of listeners.get(event) || []) handler(...args);
    },
  };
}

function makeAgent({
  id,
  origin,
  provider = "pi-ai",
  model = "fake-a",
  effort = "max",
  seeded = false,
  firstLiveSeq = 0,
  selectError = false,
  selectMode = "any",
  altSelection = false,
} = {}) {
  const state = { effort, selections: [] };
  const agent = {
    id,
    get _effort() {
      return state.effort;
    },
    get _selections() {
      return state.selections;
    },
    session: {
      id,
      firstLiveSeq,
      header: origin ? { origin, isSeeded: seeded, delegationDepth: 1 } : { isSeeded: false },
    },
    model: {
      current() {
        // altSelection：模拟 DSH 把 reasoningEffort 改名为 effort 的情况
        return altSelection
          ? { provider, model, effort: state.effort }
          : { provider, model, reasoningEffort: state.effort };
      },
      select(selection) {
        if (selectError) {
          throw new Error("session append cannot reenter while another append is being published");
        }
        // selectMode=effort-only：模拟 DSH 改了 select 签名（不再接受 provider/model）
        if (selectMode === "effort-only" && selection && typeof selection === "object" && "provider" in selection) {
          throw new Error("select signature changed: unexpected provider field");
        }
        const next = typeof selection === "string" ? selection : selection && selection.reasoningEffort;
        state.effort = next;
        state.selections.push(selection);
      },
    },
  };
  return agent;
}

function makeLlm(resolver) {
  return {
    async resolveModelInfo(provider, model) {
      return resolver(provider, model);
    },
  };
}

function makeWorld({ agents, llm, config = BASE_CONFIG }) {
  const ctx = makeCtx();
  ctx.services.agents = {
    get(id) {
      return agents.find((agent) => agent.id === id);
    },
    list() {
      return agents;
    },
  };
  ctx.services.llm = llm;
  mod.apply(ctx, config);
  return ctx;
}

/** agent/created 是 serial 事件：真实框架会 await 监听器，这里用 flush 模拟。 */
async function fireAgentCreated(ctx, agent) {
  ctx.emit("agent/created", { agent, source: "startup" });
  await flush();
}

function messageOf(text) {
  return { role: "user", content: text === undefined ? [] : [{ type: "text", text }] };
}

/** 子代理收到一条用户消息：真实 inbox 在 append 完成之后才 emit，这里直接 emit。 */
function fireInbox(ctx, agent, text) {
  ctx.emit("agent/inbox/inserted", { agent, message: messageOf(text) });
}

function readLog(file) {
  const target = path.join(LOG_DIR, file);
  if (!fs.existsSync(target)) return [];
  return fs
    .readFileSync(target, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function decisionsOf(session) {
  return readLog("decisions.log").filter((entry) => entry.session === session);
}

const infoA = {
  provider: "pi-ai",
  id: "fake-a",
  name: "Fake A",
  reasoning: { efforts: ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, name: id })), defaultEffort: "medium" },
};
const infoB = {
  provider: "pi-ai",
  id: "fake-b",
  name: "Fake B",
  reasoning: { efforts: ["off", "low", "high", "max"].map((id) => ({ id, name: id })), defaultEffort: "low" },
};
const infoC = { provider: "pi-ai", id: "fake-c", name: "Fake C" };

let sessionCounter = 0;
async function runSubagent({
  text,
  info = infoA,
  model = "fake-a",
  effort = "max",
  config = BASE_CONFIG,
  prewarm = true,
  seeded = false,
  firstLiveSeq = 0,
  selectError = false,
  selectMode = "any",
  altSelection = false,
}) {
  const id = `sess-sub-${++sessionCounter}`;
  const agent = makeAgent({ id, origin: "subagent", model, effort, seeded, firstLiveSeq, selectError, selectMode, altSelection });
  const ctx = makeWorld({ agents: [agent], llm: makeLlm(() => info), config });
  if (prewarm) await fireAgentCreated(ctx, agent);
  fireInbox(ctx, agent, text);
  return { id, agent, ctx };
}

/* ------------------------------------------------------------------ *
 * 1. 模块形态
 * ------------------------------------------------------------------ */
check(
  "模块导出 name / apply / default 都在",
  mod.name === "auto-effort" && typeof mod.apply === "function" && mod.default?.apply === mod.apply,
  `name=${mod.name}`,
);

/* ------------------------------------------------------------------ *
 * 2. 主会话：零改动、零决策日志、不预热
 * ------------------------------------------------------------------ */
const mainAgent = makeAgent({
  id: "sess-main-1",
  origin: undefined,
  model: "fake-main",
  effort: "max",
});
const mainCtx = makeWorld({ agents: [mainAgent], llm: makeLlm(() => ({ ...infoA, id: "fake-main" })) });
await fireAgentCreated(mainCtx, mainAgent);
fireInbox(mainCtx, mainAgent, "设计并落地一套组件库规范，重构现有 20 个页面");
check("主会话收到消息也不改档", mainAgent._selections.length === 0 && mainAgent._effort === "max");
const mainDecisionLines = decisionsOf("sess-main-1");
const mainCapabilityLines = readLog("boot.log").filter((entry) => entry.kind === "capability" && entry.route === "pi-ai/fake-main");
check(
  "主会话不写 decisions.log、也不预热能力",
  mainDecisionLines.length === 0 && mainCapabilityLines.length === 0,
  `decisions=${mainDecisionLines.length}, capability=${mainCapabilityLines.length}`,
);

/* ------------------------------------------------------------------ *
 * 3. 打分预期（任务书里的参考）
 * ------------------------------------------------------------------ */
const readFiles = await runSubagent({ text: "读取这三个文件，把导出函数和参数列出来" });
check("“读取这三个文件…” → low", readFiles.agent._effort === "low", `to=${readFiles.agent._effort}`);
const readFilesLine = decisionsOf(readFiles.id)[0];
check(
  "首条决策日志 from=max to=low target=minimal first=true",
  readFilesLine?.kind === "subagent" &&
    readFilesLine?.from === "max" &&
    readFilesLine?.to === "low" &&
    readFilesLine?.target === "minimal" &&
    readFilesLine?.first === true &&
    readFilesLine?.via === "inbox-inserted",
  JSON.stringify(readFilesLine),
);

const button = await runSubagent({ text: "把这个按钮的颜色改成品牌色 #1677ff" });
check("“改按钮颜色” → low（fake-a 无 minimal 就近对齐）", button.agent._effort === "low", `to=${button.agent._effort}`);

const loginPage = await runSubagent({ text: "写一个登录页，包含表单校验和错误提示" });
check("“写登录页…” → medium", loginPage.agent._effort === "medium", `to=${loginPage.agent._effort}`);

const orders = await runSubagent({ text: "给订单列表加分页和筛选，对接后端 /api/orders" });
check(
  "“订单列表分页筛选对接后端” → medium 或 high",
  orders.agent._effort === "medium" || orders.agent._effort === "high",
  `to=${orders.agent._effort}`,
);

const design = await runSubagent({ text: "设计并落地一套组件库规范，重构现有 20 个页面" });
check("“组件库规范 + 重构 20 页面” → max", design.agent._effort === "max", `to=${design.agent._effort}`);

/* ------------------------------------------------------------------ *
 * 4. 同一子代理再来消息：不重复决策、不再 select
 * ------------------------------------------------------------------ */
{
  const selectionsBefore = readFiles.agent._selections.length;
  const linesBefore = decisionsOf(readFiles.id).length;
  fireInbox(readFiles.ctx, readFiles.agent, "继续，把剩下的文件也看了");
  check(
    "第二条消息不再改档、不重复写决策",
    readFiles.agent._effort === "low" &&
      readFiles.agent._selections.length === selectionsBefore &&
      decisionsOf(readFiles.id).length === linesBefore,
    `to=${readFiles.agent._effort}, selects=${readFiles.agent._selections.length}`,
  );
}

/* ------------------------------------------------------------------ *
 * 5. 模型没有 reasoning efforts：完全不动档、不崩
 * ------------------------------------------------------------------ */
const noReasoning = await runSubagent({ text: "设计并落地一套组件库规范，重构现有 20 个页面", info: infoC, model: "fake-c" });
check(
  "模型 efforts 为空 → 不动档、不崩",
  noReasoning.agent._effort === "max" && noReasoning.agent._selections.length === 0,
  `to=${noReasoning.agent._effort}`,
);
const noReasoningSkip = decisionsOf(noReasoning.id).find((entry) => entry.skip);
check("模型 efforts 为空 → skip=no-reasoning", noReasoningSkip?.skip === "no-reasoning", JSON.stringify(noReasoningSkip));

/* ------------------------------------------------------------------ *
 * 6. 冷路由：首条消息 skip=warming，预热后下一条消息生效
 * ------------------------------------------------------------------ */
{
  const id = `sess-sub-${++sessionCounter}`;
  const agent = makeAgent({ id, origin: "subagent", model: "fake-b", effort: "max" });
  const ctx = makeWorld({ agents: [agent], llm: makeLlm(() => infoB) });
  fireInbox(ctx, agent, "读取这三个文件，把导出函数和参数列出来"); // 没有 agent/created 预热
  const warmingLine = decisionsOf(id)[0];
  check("冷路由首条消息 skip=warming、不改档", warmingLine?.skip === "warming" && agent._selections.length === 0, JSON.stringify(warmingLine));
  await fireAgentCreated(ctx, agent); // 模拟创建时预热完成
  fireInbox(ctx, agent, "读取这三个文件，把导出函数和参数列出来");
  check("预热完成后定档 low（无 minimal 时就近对齐）", agent._effort === "low", `to=${agent._effort}`);
}

/* ------------------------------------------------------------------ *
 * 6b. 冷路由：首条大任务书 warming 后，第二条短消息不能拿来定档
 * ------------------------------------------------------------------ */
{
  const bigTask = "设计并落地一套组件库规范，重构现有 20 个页面";
  const id = `sess-sub-${++sessionCounter}`;
  const agent = makeAgent({ id, origin: "subagent", model: "fake-b", effort: "max" });
  const ctx = makeWorld({ agents: [agent], llm: makeLlm(() => infoB) });
  fireInbox(ctx, agent, bigTask); // 首条：能力还没好 → warming（缓存任务书）
  await fireAgentCreated(ctx, agent); // 预热完成（fake-b: off/low/high/max）
  fireInbox(ctx, agent, "继续，把剩下的文件也看了"); // 第二条很短，不能拿它定档
  const line = decisionsOf(id).find((entry) => !entry.skip);
  check(
    "冷路由第二条短消息 → 沿用首条任务书定档（→ max）",
    agent._effort === "max" && line?.to === "max" && line?.chars === bigTask.length,
    JSON.stringify(line),
  );
}

/* ------------------------------------------------------------------ *
 * 6c. v0.2.7：冷路由首条消息会自动补预热（不再只依赖 agent/created）
 * ------------------------------------------------------------------ */
{
  const id = `sess-sub-${++sessionCounter}`;
  const agent = makeAgent({ id, origin: "subagent", model: "fake-b", effort: "max" });
  const ctx = makeWorld({ agents: [agent], llm: makeLlm(() => infoB) });
  fireInbox(ctx, agent, "读取这三个文件，把导出函数和参数列出来"); // 故意不发 agent/created
  await flush(); // 等 inbox-warming 的异步预热完成
  const warmLine = readLog("boot.log").find((entry) => entry.kind === "capability" && entry.source === "inbox-warming");
  check(
    "冷路由首条消息自动触发预热（source=inbox-warming）",
    Boolean(warmLine) && warmLine?.route === "pi-ai/fake-b",
    JSON.stringify(warmLine),
  );
  fireInbox(ctx, agent, "读取这三个文件，把导出函数和参数列出来");
  check(
    "自动预热后第二条消息即可定档 low（不依赖 agent/created）",
    agent._effort === "low" && decisionsOf(id).some((entry) => entry.to === "low"),
    `to=${agent._effort}`,
  );
}

/* ------------------------------------------------------------------ *
 * 7. fork / 续跑：任务书够长就打分（只降不升），短消息保持继承档
 * ------------------------------------------------------------------ */
const seededRead = await runSubagent({ text: "读取这三个文件，把导出函数和参数列出来", seeded: true });
const seededReadLine = decisionsOf(seededRead.id)[0];
check(
  "fork 子代理任务书够长 → 按难度打分（max→low）",
  seededRead.agent._effort === "low" && seededRead.agent._selections.length === 1,
  `to=${seededRead.agent._effort}`,
);
check(
  "fork 决策日志 seeded=true、target=minimal",
  seededReadLine?.seeded === true && seededReadLine?.target === "minimal" && seededReadLine?.from === "max",
  JSON.stringify(seededReadLine),
);

const seededBig = await runSubagent({ text: "设计并落地一套组件库规范，重构现有 20 个页面", seeded: true });
check(
  "fork 大任务 + 继承 max → 维持 max、不 select",
  seededBig.agent._effort === "max" &&
    seededBig.agent._selections.length === 0 &&
    decisionsOf(seededBig.id)[0]?.unchanged === true,
  JSON.stringify(decisionsOf(seededBig.id)[0]),
);

const seededMedium = await runSubagent({
  text: "设计并落地一套组件库规范，重构现有 20 个页面",
  seeded: true,
  effort: "medium",
});
const seededMediumLine = decisionsOf(seededMedium.id)[0];
check(
  "fork 继承 medium：大任务也只封顶 medium（只降不升）",
  seededMedium.agent._effort === "medium" &&
    seededMedium.agent._selections.length === 0 &&
    seededMediumLine?.cap === "inherited",
  JSON.stringify(seededMediumLine),
);

const seededShort = await runSubagent({ text: "继续上次没做完的任务", seeded: true });
const seededShortLine = decisionsOf(seededShort.id).find((entry) => entry.skip);
check(
  "fork 短消息（继续）→ 保持继承 max、skip=seeded-keep/continuation-keep",
  seededShort.agent._effort === "max" &&
    seededShort.agent._selections.length === 0 &&
    ["seeded-keep", "continuation-keep"].includes(seededShortLine?.skip),
  JSON.stringify(seededShortLine),
);

const seededOff = await runSubagent({
  text: "读取这三个文件，把导出函数和参数列出来",
  seeded: true,
  config: { ...BASE_CONFIG, seededScoring: false },
});
check(
  "seededScoring=false → fork 一律保持继承档",
  seededOff.agent._effort === "max" &&
    decisionsOf(seededOff.id).find((entry) => entry.skip)?.skip === "seeded-keep",
  JSON.stringify(decisionsOf(seededOff.id)),
);

const resumed = await runSubagent({ text: "继续上次没做完的任务", firstLiveSeq: 42 });
const resumedLine = decisionsOf(resumed.id).find((entry) => entry.skip);
check(
  "续跑子代理（firstLiveSeq>0，短消息）→ 不改档",
  resumed.agent._effort === "max" &&
    resumed.agent._selections.length === 0 &&
    ["seeded-keep", "continuation-keep"].includes(resumedLine?.skip),
  JSON.stringify(resumedLine),
);

/* ------------------------------------------------------------------ *
 * 8. select 抛重入错误：不崩、记 skip=select-failed
 * ------------------------------------------------------------------ */
const failing = await runSubagent({ text: "写一个登录页", selectError: true });
const failingLine = decisionsOf(failing.id).find((entry) => entry.skip);
const failingBoot = readLog("boot.log").find((entry) => entry.kind === "handler-error" && entry.session === failing.id);
check(
  "select 失败 → 记 skip=select-failed 且不崩",
  failingLine?.skip === "select-failed" && Boolean(failingBoot),
  JSON.stringify(failingLine),
);

/* ------------------------------------------------------------------ *
 * 9. 英文任务书
 * ------------------------------------------------------------------ */
const enRead = await runSubagent({ text: "read these three files and list the exported function signatures" });
check("英文“读三个文件列函数” → low", enRead.agent._effort === "low", `to=${enRead.agent._effort}`);

const enRefactor = await runSubagent({ text: "refactor the billing module across 12 files and fix a race condition" });
check("英文“重构 12 文件 + 修竞态” → high 或 max", ["high", "max"].includes(enRefactor.agent._effort), `to=${enRefactor.agent._effort}`);

const enDesign = await runSubagent({ text: "design and implement a component library spec, refactor the existing 20 pages" });
check("英文“设计组件库 + 重构 20 页面” → max", enDesign.agent._effort === "max", `to=${enDesign.agent._effort}`);

/* ------------------------------------------------------------------ *
 * 10. agent/created 预热：首条消息直接定档
 * ------------------------------------------------------------------ */
const prewarmLine = readLog("boot.log").find((entry) => entry.kind === "capability-prewarm" && entry.session === readFiles.id);
check(
  "agent/created 预热 settled=true 并留 capability-prewarm",
  prewarmLine?.settled === true && prewarmLine?.timedOut === false,
  JSON.stringify(prewarmLine),
);
const readFilesCapability = readLog("boot.log").find((entry) => entry.kind === "capability" && entry.source === "agent-created");
check("能力缓存来源标记 source=agent-created", Boolean(readFilesCapability), JSON.stringify(readFilesCapability));
check("首条消息决定没有 skip（有缓存直接定档）", !readFilesLine?.skip && readFilesLine?.to === "low", JSON.stringify(readFilesLine));

/* ------------------------------------------------------------------ *
 * 11. 监听带 global:true：不依赖 scope 过滤也能收到事件
 * ------------------------------------------------------------------ */
check(
  "agent/created 与 agent/inbox/inserted 监听都带 global:true",
  readFiles.ctx.listenerOptions.get("agent/created")?.global === true &&
    readFiles.ctx.listenerOptions.get("agent/inbox/inserted")?.global === true,
  JSON.stringify([...readFiles.ctx.listenerOptions.entries()]),
);

/* ------------------------------------------------------------------ *
 * 12. 目标等于当前档：unchanged=true，不调用 select
 * ------------------------------------------------------------------ */
const unchangedRun = await runSubagent({ text: "写一个登录页，包含表单校验和错误提示", effort: "medium" });
const unchangedLine = decisionsOf(unchangedRun.id)[0];
check(
  "目标档与当前一致 → unchanged=true、不重复 select",
  unchangedRun.agent._effort === "medium" && unchangedRun.agent._selections.length === 0 && unchangedLine?.unchanged === true,
  JSON.stringify(unchangedLine),
);

/* ------------------------------------------------------------------ *
 * 13. 配置写错档位名：回退默认并留 config-warning
 * ------------------------------------------------------------------ */
const badConfig = await runSubagent({ text: "写一个登录页", config: { ...BASE_CONFIG, minEffort: "foo" } });
const configWarnings = readLog("boot.log").filter((entry) => entry.kind === "config-warning");
check(
  "未知 minEffort 回退 minimal 并写 config-warning",
  configWarnings.some((entry) => String(entry.note).includes("minEffort")) && badConfig.agent._effort === "medium",
  JSON.stringify(configWarnings),
);

/* ------------------------------------------------------------------ *
 * 13b. logMaxBytes 配置化（v0.2.2）
 * ------------------------------------------------------------------ */
function lastApplyEnter() {
  // boot.log 可能因 logMaxBytes 测试轮转，按 [.1, 当前] 的时间顺序拼接后再找最新。
  return [...readLog("boot.log.1"), ...readLog("boot.log")].reverse().find((entry) => entry.kind === "apply-enter");
}
{
  makeWorld({ agents: [], llm: makeLlm(() => infoA) });
  check("logMaxBytes 默认 4MB", lastApplyEnter()?.config?.logMaxBytes === 4194304, JSON.stringify(lastApplyEnter()?.config));

  makeWorld({ agents: [], llm: makeLlm(() => infoA), config: { ...BASE_CONFIG, logMaxBytes: 2048 } });
  check("logMaxBytes 可自定义（2048）", lastApplyEnter()?.config?.logMaxBytes === 2048, JSON.stringify(lastApplyEnter()?.config));

  makeWorld({ agents: [], llm: makeLlm(() => infoA), config: { ...BASE_CONFIG, logMaxBytes: 100 } });
  const badWarning = readLog("boot.log").some((entry) => entry.kind === "config-warning" && String(entry.note).includes("logMaxBytes"));
  check(
    "logMaxBytes 过小回退默认并写 warning",
    lastApplyEnter()?.config?.logMaxBytes === 4194304 && badWarning,
    JSON.stringify(lastApplyEnter()?.config),
  );

  const decisionLog = path.join(LOG_DIR, "decisions.log");
  fs.writeFileSync(decisionLog, "y".repeat(3000));
  await runSubagent({ text: "写一个登录页", config: { ...BASE_CONFIG, logMaxBytes: 2048 } });
  check("自定义 logMaxBytes 生效：超 2048 即轮转", fs.existsSync(`${decisionLog}.1`));
}

/* ------------------------------------------------------------------ *
 * 13c. 环境变量覆盖（v0.2.3）
 * ------------------------------------------------------------------ */
{
  const envNames = ["DSH_SUBAGENT_EFFORT_MIN", "DSH_SUBAGENT_EFFORT_LOG_MAX_BYTES"];
  const saved = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  try {
    process.env.DSH_SUBAGENT_EFFORT_MIN = "high";
    process.env.DSH_SUBAGENT_EFFORT_LOG_MAX_BYTES = "2048";
    makeWorld({ agents: [], llm: makeLlm(() => infoA) });
    const applied = lastApplyEnter();
    check(
      "环境变量 MIN=high / LOG_MAX_BYTES=2048 覆盖配置并记录 env",
      applied?.config?.minEffort === "high" &&
        applied?.config?.logMaxBytes === 2048 &&
        applied?.env?.["DSH_SUBAGENT_EFFORT_MIN"] === "high",
      JSON.stringify({ config: applied?.config, env: applied?.env }),
    );

    process.env.DSH_SUBAGENT_EFFORT_MIN = "bogus";
    makeWorld({ agents: [], llm: makeLlm(() => infoA) });
    // boot.log 在上面的 2048 字节轮转测试里可能已轮转，连 .1 一起找。
    const envWarning = [...readLog("boot.log"), ...readLog("boot.log.1")].some(
      (entry) => entry.kind === "config-warning" && String(entry.note).includes("DSH_SUBAGENT_EFFORT_MIN"),
    );
    check(
      "无效环境变量被忽略并写 warning，配置保持默认",
      envWarning && lastApplyEnter()?.config?.minEffort === "minimal",
      JSON.stringify({ min: lastApplyEnter()?.config?.minEffort, envWarning }),
    );
  } finally {
    for (const name of envNames) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
}

/* ------------------------------------------------------------------ *
 * 13d. 任务类型预设 cap（v0.2.3）：调研/评审封顶 high，有实现动词不封顶
 * ------------------------------------------------------------------ */
{
  const longResearch = `调研现有模块的架构与可维护性，评估设计规范并输出完整报告。${"这是背景说明。".repeat(600)}`;
  const research = await runSubagent({ text: longResearch });
  const researchLine = decisionsOf(research.id)[0];
  check(
    "调研类长任务 → research-cap 封顶 high",
    research.agent._effort === "high" &&
      researchLine?.cap === "research-cap" &&
      researchLine?.typeCap === "research-cap" &&
      researchLine?.target === "max",
    JSON.stringify({ effort: research.agent._effort, line: researchLine }),
  );

  const review = await runSubagent({ text: "审查这个 PR 的代码质量，评估有没有明显缺陷，给评审意见" });
  const reviewLine = decisionsOf(review.id)[0];
  check(
    "评审类任务 → 记 typeCap=review-cap（无实现动词）",
    reviewLine?.typeCap === "review-cap" && review.agent._effort === "medium",
    JSON.stringify({ effort: review.agent._effort, line: reviewLine }),
  );

  const mixedRun = await runSubagent({ text: "先调研现有架构，然后重构为模块化结构，实现新导出接口" });
  const mixedLine = decisionsOf(mixedRun.id)[0];
  check(
    "调研+实现混合任务 → 不预设封顶（typeCap 为空）",
    mixedLine?.typeCap === undefined && mixedRun.agent._effort === "medium",
    JSON.stringify({ effort: mixedRun.agent._effort, line: mixedLine }),
  );

  process.env.DSH_SUBAGENT_EFFORT_TASK_TYPE_CAPS = "false";
  try {
    makeWorld({ agents: [], llm: makeLlm(() => infoA) });
    const researchOff = await runSubagent({ text: longResearch });
    const offLine = decisionsOf(researchOff.id)[0];
    check(
      "环境变量 TASK_TYPE_CAPS=false → 关闭类型封顶，长调研任务保持 max",
      researchOff.agent._effort === "max" && offLine?.typeCap === undefined,
      JSON.stringify({ effort: researchOff.agent._effort, line: offLine }),
    );
  } finally {
    delete process.env.DSH_SUBAGENT_EFFORT_TASK_TYPE_CAPS;
  }
}

/* ------------------------------------------------------------------ *
 * 14. 日志轮转：decisions.log 超上限后轮转到 .1
 * ------------------------------------------------------------------ */
{
  const decisionLog = path.join(LOG_DIR, "decisions.log");
  fs.writeFileSync(decisionLog, "x".repeat(4 * 1024 * 1024 + 64));
  await runSubagent({ text: "写一个登录页" });
  check("decisions.log 超 4MB 轮转到 .1", fs.existsSync(`${decisionLog}.1`));
}

/* ------------------------------------------------------------------ *
 * 15. disabled：不注册监听
 * ------------------------------------------------------------------ */
{
  const id = "sess-sub-disabled";
  const agent = makeAgent({ id, origin: "subagent" });
  const ctx = makeWorld({ agents: [agent], llm: makeLlm(() => infoA), config: { ...BASE_CONFIG, enabled: false } });
  check("enabled=false → 不注册任何监听", ctx.listenerOptions.size === 0, `listeners=${ctx.listenerOptions.size}`);
}

/* ------------------------------------------------------------------ *
 * 16. 首轮 turn/start 只读核对：applied=true（主路径确实生效）
 * ------------------------------------------------------------------ */
{
  const verifyRun = await runSubagent({ text: "读取这三个文件，把导出函数和参数列出来" });
  verifyRun.ctx.emit(
    "session/event",
    verifyRun.agent.session,
    { type: "turn/start", data: { turn: 1 } },
  );
  const verifyLine = decisionsOf(verifyRun.id).find((entry) => entry.via === "verify");
  check(
    "首轮 turn/start 核对 applied=true 且记到真实 turn",
    verifyLine?.applied === true && verifyLine?.expected === "low" && verifyLine?.actual === "low" && verifyLine?.turn === 1,
    JSON.stringify(verifyLine),
  );
  verifyRun.ctx.emit("session/event", verifyRun.agent.session, { type: "turn/start", data: { turn: 2 } });
  check("核对每会话只写一次", decisionsOf(verifyRun.id).filter((entry) => entry.via === "verify").length === 1);
}

/* ------------------------------------------------------------------ *
 * 17. 没收到 agent/inbox/inserted 时，首轮核对留 missed-inbox 证据
 * ------------------------------------------------------------------ */
{
  const id = `sess-sub-${++sessionCounter}`;
  const agent = makeAgent({ id, origin: "subagent" });
  const ctx = makeWorld({ agents: [agent], llm: makeLlm(() => infoA) });
  ctx.emit("session/event", agent.session, { type: "turn/start", data: { turn: 1 } });
  const missed = decisionsOf(id).find((entry) => entry.skip === "missed-inbox");
  check("主路径没触发 → 记 skip=missed-inbox（不崩）", Boolean(missed), JSON.stringify(missed));
}

/* ------------------------------------------------------------------ *
 * 18. 输出约束 cap：只要答案 → low；只要方案 → 封顶 high
 * ------------------------------------------------------------------ */
{
  const brief = await runSubagent({ text: "只回答：要重构设计规范和 20 个页面吗？" });
  const briefLine = decisionsOf(brief.id)[0];
  check(
    "只要答案类任务 → 压到 low（brief-cap）",
    brief.agent._effort === "low" && briefLine?.cap === "brief-cap" && briefLine?.target === "max",
    JSON.stringify(briefLine),
  );

  const plan = await runSubagent({
    text: "评估一下：设计并落地一套组件库规范、重构现有 20 个页面，只输出方案大纲",
  });
  const planLine = decisionsOf(plan.id)[0];
  check(
    "只要方案类任务 → 封顶 high（plan-cap），target 仍记 max",
    plan.agent._effort === "high" && planLine?.cap === "plan-cap" && planLine?.target === "max",
    JSON.stringify(planLine),
  );
}

/* ------------------------------------------------------------------ *
 * 19. 编排层交付引导块被剥离，不污染字数/打分
 * ------------------------------------------------------------------ */
{
  const id = `sess-sub-${++sessionCounter}`;
  const agent = makeAgent({ id, origin: "subagent", model: "fake-a", effort: "max" });
  const ctx = makeWorld({ agents: [agent], llm: makeLlm(() => infoA) });
  await fireAgentCreated(ctx, agent);
  const taskText = "读取这三个文件，把导出函数和参数列出来";
  const guidance =
    "Your final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; the parent does not receive your full transcript, tool output, or reasoning. If your last action is a message to your parent, the completion notice omits your final answer; include the result and relevant evidence in that message.";
  ctx.emit("agent/inbox/inserted", {
    agent,
    message: { role: "user", content: [{ type: "text", text: taskText }, { type: "text", text: guidance }] },
  });
  const line = decisionsOf(id)[0];
  check(
    "交付引导被剥离：chars 只算任务书、定档 low",
    agent._effort === "low" && line?.chars === taskText.length && line?.to === "low",
    JSON.stringify(line),
  );
}

/* ------------------------------------------------------------------ *
 * 20. v0.2.4：signals 明细 + thresholds 自定义阈值（配置 / 环境变量 / 非法值）
 * ------------------------------------------------------------------ */
{
  // 用新派子代理断言（前面的轮转测试会把早期决策转进 decisions.log.1）
  const fresh = await runSubagent({ text: "读取这三个文件，把导出函数和参数列出来" });
  const readLine = decisionsOf(fresh.id)[0];
  check(
    "决策日志含 signals 明细（read-code 权重 0）",
    Array.isArray(readLine?.signals) &&
      readLine.signals.some((signal) => signal.tag === "read-code" && signal.weight === 0) &&
      (readLine.lengthBonus ?? 0) === 0,
    JSON.stringify(readLine?.signals),
  );
}

{
  // 同一任务书：默认阈值 → medium；把 medium 抬到 3 分 → 降到 minimal（fake-a 无 minimal → low）
  const text = "评估现有登录模块的实现思路";
  const baseline = await runSubagent({ text });
  const tight = await runSubagent({ text, config: { ...BASE_CONFIG, thresholds: { medium: 3, high: 4, max: 6 } } });
  const tightLine = decisionsOf(tight.id)[0];
  check(
    "thresholds 自定义生效：同任务书 medium→minimal（就近 low）",
    baseline.agent._effort === "medium" && tight.agent._effort === "low" && tightLine?.target === "minimal",
    `baseline=${baseline.agent._effort}, tightened=${tight.agent._effort}, ${JSON.stringify(tightLine)}`,
  );
}

{
  // 非法阈值条目 → config-warning，不崩，按默认表定档
  const warningsRun = await runSubagent({
    text: "评估现有登录模块的实现思路",
    config: { ...BASE_CONFIG, thresholds: { bogus: 2, high: "x" } },
  });
  const warnings = readLog("boot.log").filter((entry) => entry.kind === "config-warning");
  check(
    "非法 thresholds 条目记 config-warning 并回退默认",
    warnings.some((entry) => String(entry.note).includes("thresholds")) && warningsRun.agent._effort === "medium",
    JSON.stringify(warnings.map((entry) => entry.note)),
  );
}

{
  // 环境变量 DSH_SUBAGENT_EFFORT_THRESHOLDS：JSON 阈值生效，apply-enter 记录 env
  const prev = process.env.DSH_SUBAGENT_EFFORT_THRESHOLDS;
  process.env.DSH_SUBAGENT_EFFORT_THRESHOLDS = JSON.stringify({ medium: 3, high: 4, max: 6 });
  try {
    const id = `sess-sub-${++sessionCounter}`;
    const agent = makeAgent({ id, origin: "subagent", model: "fake-a", effort: "max" });
    const ctx = makeWorld({ agents: [agent], llm: makeLlm(() => infoA) });
    await fireAgentCreated(ctx, agent);
    fireInbox(ctx, agent, "评估现有登录模块的实现思路");
    const line = decisionsOf(id)[0];
    const applyEnter = [...readLog("boot.log")].reverse().find((entry) => entry.kind === "apply-enter");
    check(
      "环境变量 THRESHOLDS 生效且记入 apply-enter.env",
      agent._effort === "low" &&
        line?.target === "minimal" &&
        applyEnter?.env?.DSH_SUBAGENT_EFFORT_THRESHOLDS !== undefined,
      JSON.stringify({ line, env: applyEnter?.env }),
    );
  } finally {
    if (prev === undefined) delete process.env.DSH_SUBAGENT_EFFORT_THRESHOLDS;
    else process.env.DSH_SUBAGENT_EFFORT_THRESHOLDS = prev;
  }
}

/* ------------------------------------------------------------------ *
 * 21. v0.2.5：验收/任务号/改动类信号补漏 + 续接消息保护
 * ------------------------------------------------------------------ */
{
  const verify = await runSubagent({ text: "独立只读验收：检查这个模块的重试隔离修复是否有遗漏，不要修改任何文件" });
  const verifyLine = decisionsOf(verify.id)[0];
  check(
    "验收/检查类任务 → 命中 verify 信号（不再 0 分）",
    verify.agent._effort === "medium" && (verifyLine?.tags || []).includes("verify") && verifyLine?.score >= 1,
    JSON.stringify({ effort: verify.agent._effort, line: verifyLine }),
  );

  const taskAction = await runSubagent({ text: "你是指定前端，实现 task-5，只改这个共享组件" });
  const taskActionLine = decisionsOf(taskAction.id)[0];
  check(
    "「实现 task-5」→ 命中 task-ref（及 edit-work）信号",
    taskAction.agent._effort === "medium" &&
      (taskActionLine?.tags || []).includes("task-ref") &&
      (taskActionLine?.tags || []).includes("edit-work"),
    JSON.stringify({ effort: taskAction.agent._effort, line: taskActionLine }),
  );

  const editWork = await runSubagent({ text: "修改这个组件里的过时说法，顺带补一个测试" });
  const editWorkLine = decisionsOf(editWork.id)[0];
  check(
    "「修改这个组件…」→ 命中 edit-work 信号",
    editWork.agent._effort === "medium" && (editWorkLine?.tags || []).includes("edit-work"),
    JSON.stringify({ effort: editWork.agent._effort, line: editWorkLine }),
  );
}

{
  // 续接消息：seeded 会话保持继承档，不重评
  const continuation = await runSubagent({
    text: "已断点续接 task-8。请确认订单日志同步的最终改动已确认。",
    seeded: true,
    effort: "high",
  });
  const continuationLine = decisionsOf(continuation.id).find((entry) => entry.skip === "continuation-keep");
  check(
    "断点续接消息 → 保持继承 high、skip=continuation-keep",
    continuation.agent._effort === "high" && continuation.agent._selections.length === 0 && Boolean(continuationLine),
    JSON.stringify(continuationLine),
  );

  // 关掉 continuationKeep 后同一消息会重新打分（会降到 low）
  const continuationOff = await runSubagent({
    text: "已断点续接 task-8。请确认订单日志同步的最终改动已确认。",
    seeded: true,
    effort: "high",
    config: { ...BASE_CONFIG, continuationKeep: false },
  });
  const offLine = decisionsOf(continuationOff.id)[0];
  check(
    "continuationKeep=false → 允许重新定档（high→medium，有 task-ref 兜底）",
    continuationOff.agent._effort === "medium" && offLine?.to === "medium" && !offLine?.skip,
    JSON.stringify(offLine),
  );
}

/* ------------------------------------------------------------------ *
 * 22. v0.2.6：按真实样本再校准信号（倒装任务号 / 规格书 / 改目录 / 检查点）
 * ------------------------------------------------------------------ */
{
  const inverted = await runSubagent({
    text: "任务 task-19，请你单独实现和完成。用户需求：满四笔暂停的账号在冷却后才允许继续核查。",
  });
  const invertedLine = decisionsOf(inverted.id)[0];
  check(
    "「任务 task-19，请你实现…用户需求」→ task-ref + spec（medium）",
    inverted.agent._effort === "medium" &&
      (invertedLine?.tags || []).includes("task-ref") &&
      (invertedLine?.tags || []).includes("spec"),
    JSON.stringify({ effort: inverted.agent._effort, line: invertedLine }),
  );

  const editDir = await runSubagent({
    text: "请按 list/get/claim 开始 task-11，只改隔离目录 my-react-app/src/lib/__tests__/。",
  });
  const editDirLine = decisionsOf(editDir.id)[0];
  check(
    "「只改隔离目录 …」→ task-ref + edit-work（medium）",
    editDir.agent._effort === "medium" &&
      (editDirLine?.tags || []).includes("task-ref") &&
      (editDirLine?.tags || []).includes("edit-work"),
    JSON.stringify({ effort: editDir.agent._effort, line: editDirLine }),
  );

  const checkpoint = await runSubagent({ text: "请给我当前真实检查点：orders-completeness 是否已修好。" });
  const checkpointLine = decisionsOf(checkpoint.id)[0];
  check(
    "「检查点」不算验收 → 不命中 verify、保持 low",
    checkpoint.agent._effort === "low" && !(checkpointLine?.tags || []).includes("verify"),
    JSON.stringify({ effort: checkpoint.agent._effort, line: checkpointLine }),
  );
}

/* ------------------------------------------------------------------ *
 * 23. v0.2.8：否定指令不参与打分（「不要修改任何文件」不算改动任务）
 * ------------------------------------------------------------------ */
{
  const readOnly = await runSubagent({ text: "只读任务（不要修改任何文件）：读取 package.json 的 version 字段。" });
  const readOnlyLine = decisionsOf(readOnly.id)[0];
  check(
    "「不要修改任何文件」→ 不命中 edit-work，保持 low",
    readOnly.agent._effort === "low" &&
      !(readOnlyLine?.tags || []).includes("edit-work"),
    JSON.stringify({ effort: readOnly.agent._effort, line: readOnlyLine }),
  );

  const researchNeg = await runSubagent({ text: "调研现有模块的架构与可维护性，不要修改任何文件，输出完整报告。" });
  const researchNegLine = decisionsOf(researchNeg.id)[0];
  check(
    "「调研…不要修改」→ 否定指令不取消 research-cap",
    researchNegLine?.typeCap === "research-cap" && !(researchNegLine?.tags || []).includes("edit-work"),
    JSON.stringify(researchNegLine),
  );
}

/* ------------------------------------------------------------------ *
 * 24. v0.3.0：logHeadChars（隐私模式）——0 不落盘任务书摘要、自定义长度截断、环境变量
 * ------------------------------------------------------------------ */
{
  const privateRun = await runSubagent({
    text: "读取这三个文件，把导出函数和参数列出来",
    config: { ...BASE_CONFIG, logHeadChars: 0 },
  });
  const privateLine = decisionsOf(privateRun.id)[0];
  check(
    "logHeadChars=0 → 决策日志不写 head（隐私模式）",
    privateRun.agent._effort === "low" && privateLine?.head === undefined,
    JSON.stringify(privateLine),
  );

  const shortHead = await runSubagent({
    text: "读取这三个文件，把导出函数、参数、默认值、调用示例和注意事项都列出来，越详细越好",
    config: { ...BASE_CONFIG, logHeadChars: 20 },
  });
  const shortHeadLine = decisionsOf(shortHead.id)[0];
  check(
    "logHeadChars=20 → head 截断到 20 字（含省略号 21）",
    typeof shortHeadLine?.head === "string" && shortHeadLine.head.length <= 21,
    JSON.stringify(shortHeadLine?.head),
  );

  const prev = process.env.DSH_SUBAGENT_EFFORT_LOG_HEAD_CHARS;
  process.env.DSH_SUBAGENT_EFFORT_LOG_HEAD_CHARS = "0";
  try {
    const id = `sess-sub-${++sessionCounter}`;
    const agent = makeAgent({ id, origin: "subagent", model: "fake-a", effort: "max" });
    const ctx = makeWorld({ agents: [agent], llm: makeLlm(() => infoA) });
    await fireAgentCreated(ctx, agent);
    fireInbox(ctx, agent, "读取这三个文件，把导出函数和参数列出来");
    const line = decisionsOf(id)[0];
    const applyEnter = [...readLog("boot.log")].reverse().find((entry) => entry.kind === "apply-enter");
    check(
      "环境变量 LOG_HEAD_CHARS=0 → 生效且记入 apply-enter.env",
      line?.head === undefined && applyEnter?.env?.DSH_SUBAGENT_EFFORT_LOG_HEAD_CHARS !== undefined,
      JSON.stringify({ line, env: applyEnter?.env }),
    );
  } finally {
    if (prev === undefined) delete process.env.DSH_SUBAGENT_EFFORT_LOG_HEAD_CHARS;
    else process.env.DSH_SUBAGENT_EFFORT_LOG_HEAD_CHARS = prev;
  }
}

/* ------------------------------------------------------------------ *
 * 25. v0.4.0：加载自检（selfcheck）写入 boot.log 且通过
 * ------------------------------------------------------------------ */
{
  const selfCheck = [...readLog("boot.log")].reverse().find((entry) => entry.kind === "selfcheck");
  check(
    "apply 时写入 selfcheck 且通过（8 项）",
    selfCheck?.pass === true && selfCheck?.checks === 8 && (selfCheck.failed ?? []).length === 0,
    JSON.stringify(selfCheck),
  );
}

/* ------------------------------------------------------------------ *
 * 26. v0.5.0：静默健康巡检（health / alert 只写日志、不进会话）+ effect 清理
 * ------------------------------------------------------------------ */
{
  const savedSetInterval = globalThis.setInterval;
  const timers = [];
  globalThis.setInterval = (fn, ms) => {
    timers.push({ fn, ms });
    return { unref() {} };
  };
  try {
    const ctx = makeWorld({ agents: [], llm: makeLlm(() => infoA) });
    const latestProbe = () =>
      [...readLog("boot.log.1"), ...readLog("boot.log")].reverse().find((entry) => entry.kind === "health" || entry.kind === "alert");
    const applyProbe = latestProbe();
    check(
      "apply 时写 health 行且 pass=true（静默，不进会话）",
      applyProbe?.pass === true && applyProbe?.selfcheck === true,
      JSON.stringify(applyProbe),
    );
    check(
      "注册静默健康巡检定时器（默认 30 分钟）",
      timers.length === 1 && timers[0].ms === 30 * 60 * 1000,
      JSON.stringify(timers.map((item) => item.ms)),
    );
    timers[0].fn();
    const timerProbe = latestProbe();
    check(
      "定时器触发后再次写 health/alert 行（只写日志）",
      timerProbe?.kind === "health" && timerProbe?.pass === true,
      JSON.stringify(timerProbe),
    );
    check(
      "健康巡检定时器挂在 Cordis effect 上（热重载时自动清理）",
      ctx.disposers.length === 1 && typeof ctx.disposers[0] === "function",
      JSON.stringify(ctx.disposers.length),
    );
    ctx.disposers.forEach((dispose) => {
      try {
        dispose();
      } catch {
        /* 清理失败不影响断言 */
      }
    });
  } finally {
    globalThis.setInterval = savedSetInterval;
  }
}

{
  const savedSetInterval = globalThis.setInterval;
  let created = 0;
  globalThis.setInterval = () => {
    created += 1;
    return { unref() {} };
  };
  try {
    makeWorld({ agents: [], llm: makeLlm(() => infoA), config: { ...BASE_CONFIG, healthCheck: false } });
    check("healthCheck=false → 不注册健康巡检定时器", created === 0, String(created));
  } finally {
    globalThis.setInterval = savedSetInterval;
  }
}

/* ------------------------------------------------------------------ *
 * 27. v1.1.0：决策/能力持久化——热重载后不重复定档、不冷启动 warming
 * ------------------------------------------------------------------ */
{
  const stateFile = path.join(LOG_DIR, ".auto-effort-state.json");
  check("persist=false（自检默认）不落盘状态文件", !fs.existsSync(stateFile), stateFile);
  const cfg = { ...BASE_CONFIG, persist: true, logHeadChars: 0 };
  const agent1 = makeAgent({ id: "sess-persist-1", origin: "subagent", model: "fake-a", effort: "max" });
  const world1 = makeWorld({ agents: [agent1], llm: makeLlm(() => infoA), config: cfg });
  await fireAgentCreated(world1, agent1);
  fireInbox(world1, agent1, "读取这三个文件，把导出函数和参数列出来");
  const before = decisionsOf("sess-persist-1").length;
  const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  check(
    "决策落盘：state 文件含 decided 与 capability",
    saved?.decided?.["sess-persist-1"]?.effort === "low" && Object.keys(saved?.capabilities || {}).length >= 1,
    JSON.stringify({ decided: Object.keys(saved?.decided || {}), caps: Object.keys(saved?.capabilities || {}) }),
  );

  // 模拟热重载：同一会话、新 ctx（新 apply），应恢复 decided 且不再重复定档
  const agent2 = makeAgent({ id: "sess-persist-1", origin: "subagent", model: "fake-a", effort: "low" });
  const world2 = makeWorld({ agents: [agent2], llm: makeLlm(() => infoA), config: cfg });
  const stateLoaded = [...readLog("boot.log.1"), ...readLog("boot.log")].reverse().find((entry) => entry.kind === "state-loaded");
  fireInbox(world2, agent2, "读取这三个文件，把导出函数和参数列出来");
  const after = decisionsOf("sess-persist-1").length;
  check(
    "热重载后恢复 decided：老会话不重复定档",
    before === after && stateLoaded?.decided >= 1 && agent2._selections.length === 0,
    JSON.stringify({ before, after, stateLoaded }),
  );

  // 能力缓存也恢复：新会话、无 agent/created 预热，首条消息应直接定档而不是 warming
  const agent3 = makeAgent({ id: "sess-persist-2", origin: "subagent", model: "fake-a", effort: "max" });
  const world3 = makeWorld({ agents: [agent3], llm: makeLlm(() => infoA), config: cfg });
  fireInbox(world3, agent3, "读取这三个文件，把导出函数和参数列出来");
  const line3 = decisionsOf("sess-persist-2")[0];
  check(
    "热重载后恢复能力缓存：首条消息直接定档（不再 warming）",
    line3 && !line3.skip && agent3._effort === "low",
    JSON.stringify(line3),
  );
  fs.rmSync(stateFile, { force: true });
}

/* ------------------------------------------------------------------ *
 * 28. v1.2.0：DSH 兼容层（字段别名 / select 签名 / origin 变体 / inbox 缺失回退 / 告警）
 * ------------------------------------------------------------------ */
{
  const alt = await runSubagent({ text: "读取这三个文件，把导出函数和参数列出来", altSelection: true });
  const altLine = decisionsOf(alt.id)[0];
  check(
    "effort 字段别名（effort=）也能读出继承档",
    alt.agent._effort === "low" && altLine?.from === "max" && altLine?.to === "low",
    JSON.stringify(altLine),
  );

  const compatSelect = await runSubagent({ text: "读取这三个文件，把导出函数和参数列出来", selectMode: "effort-only" });
  const compatLine = decisionsOf(compatSelect.id)[0];
  const compatBoot = readLog("boot.log").filter((entry) => entry.kind === "select-compat" && entry.session === compatSelect.id);
  check(
    "select 签名变化时退化为 {reasoningEffort} 并记 select-compat",
    compatSelect.agent._effort === "low" &&
      compatLine?.to === "low" &&
      compatBoot.some((entry) => entry.attempt === "effort-only"),
    JSON.stringify({ line: compatLine, boot: compatBoot }),
  );

  {
    const id = `sess-sub-${++sessionCounter}`;
    const agent = makeAgent({ id, origin: "child-agent", model: "fake-a", effort: "max" });
    const ctx = makeWorld({ agents: [agent], llm: makeLlm(() => infoA) });
    await fireAgentCreated(ctx, agent);
    fireInbox(ctx, agent, "读取这三个文件，把导出函数和参数列出来");
    const line = decisionsOf(id)[0];
    check("origin=child-agent 也按子代理处理", agent._effort === "low" && line?.to === "low", JSON.stringify(line));
  }

  {
    const id = `sess-fallback-${++sessionCounter}`;
    const agent = makeAgent({ id, origin: "subagent", model: "fake-a", effort: "max" });
    agent.session.events = [{ role: "user", content: [{ type: "text", text: "读取这三个文件，把导出函数和参数列出来" }] }];
    const ctx = makeWorld({ agents: [agent], llm: makeLlm(() => infoA) });
    await fireAgentCreated(ctx, agent);
    ctx.emit("session/event", agent.session, { type: "turn/start", data: { turn: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const fallbackLine = decisionsOf(id).find((entry) => entry.via === "fallback");
    check(
      "inbox 缺失时 fallback 从会话消息取任务书并定档 low",
      agent._effort === "low" && fallbackLine?.to === "low" && fallbackLine?.fallback === true,
      JSON.stringify(fallbackLine),
    );
  }

  {
    const savedSetInterval = globalThis.setInterval;
    const timers = [];
    globalThis.setInterval = (fn, ms) => {
      timers.push({ fn, ms });
      return { unref() {} };
    };
    try {
      const id = `sess-sub-${++sessionCounter}`;
      const agent = makeAgent({ id, origin: "subagent", model: "fake-a", effort: "max" });
      const ctx = makeWorld({ agents: [agent], llm: makeLlm(() => infoA) });
      await fireAgentCreated(ctx, agent); // 只创建，不发 inbox
      timers[0].fn(); // 手动触发健康巡检
      const alertLine = [...readLog("boot.log.1"), ...readLog("boot.log")].reverse().find((entry) => entry.kind === "alert");
      check(
        "有创建无 inbox → 健康巡检记 alert inbox-hook-missing",
        Array.isArray(alertLine?.alerts) && alertLine.alerts.some((item) => String(item).includes("inbox-hook-missing")),
        JSON.stringify(alertLine),
      );
      ctx.disposers.forEach((dispose) => {
        try {
          dispose();
        } catch {
          /* 清理失败不影响断言 */
        }
      });
    } finally {
      globalThis.setInterval = savedSetInterval;
    }
  }
}

/* ------------------------------------------------------------------ *
 * 汇总
 * ------------------------------------------------------------------ */
const failed = results.filter((item) => !item.ok);
console.log("\n----------------------------------------");
console.log(`断言 ${results.length} 条，通过 ${results.length - failed.length} 条，失败 ${failed.length} 条`);
console.log(`日志目录（本次自检）：${LOG_DIR}`);
if (failed.length > 0) {
  for (const item of failed) console.log(`  FAILED: ${item.title}`);
  process.exitCode = 1;
}
