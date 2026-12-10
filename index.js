/**
 * 自动调节子代理推理强度（AutoEffort / 包名 auto-effort / 插件 id dsh-subagent-effort）
 *
 * 唯一作用点：`session.header.origin === "subagent"` 的会话。
 * 在子代理收到第一份任务书时，按任务书难度打分，选出一个 reasoning effort，
 * 把决定记住并固定下来，后续轮次沿用；主会话永远直接放行（零日志、零改动）。
 *
 * 关键时序（v0.2.0 修正）：
 * - 不能在 `session/event`（turn/start 同步派发中）里调用 `agent.model.select()`：
 *   select 内部会 `session.append("model/selection")`，而 Session 在另一条 append
 *   发布期间禁止重入（`session append cannot reenter while another append is
 *   being published`）。
 * - 安全时机是 `agent/inbox/inserted`：inbox 实现先 append 完 `agent/inbox/spliced`，
 *   返回后才 emit 该事件，此时不在任何 append 发布中，select 合法；且它发生在
 *   子代理首轮 turn/start 之前，preStep 读到的就是新档位。
 * - 任务书文本也从该事件的 message 直接取得（prompt 已入 inbox）。
 * - 模型能力（llm.resolveModelInfo）仍靠 `agent/created`（serial，框架会 await
 *   监听器）预热；inbox 插入时缓存通常已就绪，未就绪则记 skip 等下一轮。
 *
 * v0.2.1 完善：
 * - 剥离编排层追加的交付引导块（"Your final answer is delivered automatically…"），
 *   不让固定样板污染字数与关键词打分。
 * - 输出约束 cap：只要答案类压到 low，只要方案/大纲类封顶 high。
 * - fork/续跑（isSeeded / firstLiveSeq>0）不再一律保持：任务书够长就按难度打分，
 *   但只降不升（上限 = 继承档），短消息（"继续"）仍保持继承档。
 * - 英文信号补充；修正"冷路由首条消息 warming 后，第二条短消息误定档"的问题
 *   （缓存第一条任务书作为定档依据）；决策日志增加 target / cap 字段便于调参。
 *
 * v0.2.2 完善：
 * - `logMaxBytes` 配置化（默认 4MB），日志轮转上限不再写死；
 * - 新增 `status.mjs`（运维自检：加载版本 / 生效配置 / 最近决策 / 安装状态）
 *   和 `install.mjs`（一键安装 / 卸载 / 校验 profile 的 junction 与 package.json）；
 * - 两个脚本都是纯 Node、不依赖 DSH API，改完插件无需重启即可核对环境。
 *
 * v0.2.3 完善：
 * - 环境变量覆盖：`DSH_SUBAGENT_EFFORT_*`（会话级临时调参，重启后生效，优先级高于配置）；
 * - 任务类型预设：调研/评审类默认封顶 high（只要有实现类动词就不封顶），
 *   避免「只看不做」的任务被长文本和设计词推到 xhigh/max；
 * - 新增 `stats.mjs`：汇总 decisions.log（定档分布 / cap / 跳过原因 / 升降档统计）。
 *
 * v0.2.4 完善（可解释 + 可校准）：
 * - 决策日志补 `signals`（命中的信号及各自权重）与 `lengthBonus`（字数加分），
 *   每次定档为什么是这个分数可以逐项对账；
 * - `thresholds` 配置 + `DSH_SUBAGENT_EFFORT_THRESHOLDS` 环境变量：自定义
 *   「分数 → 目标档」阈值（默认 medium≥1 / high≥3 / max≥6，与旧行为一致），
 *   没有就沿用默认表；非法条目忽略并写 config-warning；
 * - `stats.mjs` 增加「信号贡献」聚合，方便反推权重是否合理。
 *
 * v0.2.5 完善（补漏 + 防降档）：
 * - 新增三类信号：验收/复验/检查/核对/校验（+1）、动词+task-N/任务 N（+1）、
 *   修改/修复/调整+对象（+1）——修掉「实现 task-5」「只读验收…」被误判 0 分的问题；
 * - 续接消息保护：seeded/已有历史会话收到「断点续接/继续/接着…」这类消息时保持
 *   继承档、不再重评（避免 DSH 重启后把续接任务从 high 降到 low）；
 * - `continuationKeep` 可配置/可关，日志记 skip:"continuation-keep"。
 *
 * v0.2.6 完善（按真实样本再校准一轮信号）：
 * - 「task-N / 任务 N」只要出现就算 +1（不再要求紧跟在动词后），修掉
 *   「任务 task-19，请你单独实现和完成」这类倒装写法；
 * - 「用户需求 / 验收标准 / 复现步骤 / 反例 / 二审」+1（带明确规格的需求书）；
 * - edit-work 支持单字「改」+ 目录/路径/文件夹（修掉「只改隔离目录 …」误判 0 分）；
 * - verify 正则排除「检查点」（checkpoint 不是验收，避免状态询问被抬到 medium）。
 *
 * v0.2.7 修复（热重载/重启后的 warming 死循环）：
 * - `inbox-inserted` 走到 capability=warming 时，主动补一次预热（fire-and-forget），
 *   不再只依赖 `agent/created`。否则插件热重载后（内存能力缓存清空、老会话不会
 *   再触发 created）该路由会一直 skip:"warming"，直到恰好有新子代理创建。
 *
 * v0.2.8 修复（否定指令误判）：
 * - 「不要修改 / 无需改动 / 别动 / 禁止编辑…」这类否定指令在打分前剥掉，
 *   避免只读任务因为一句「不要修改任何文件」命中 edit-work 被抬到 medium；
 * - 否定式对 typeCap 同样生效（「调研…不要修复」不再取消调研封顶）。
 *
 * v0.3.0 完善（面向公开分享）：
 * - 新增 `logHeadChars`（默认 160，0 = 完全不落盘任务书摘要）：分享/提交日志前
 *   可一键关掉 `head` 字段，避免把任务正文带出去；
 * - `stats.mjs --suggest` 自动给出分布/信号/cap/跳过的调参建议，不用人工收样本分析；
 * - 插件目录新增 `.gitignore`、`package.json` 补 `engines`/`selftest.mjs`，可直接公开。
 *
 * v0.4.0 完善（加载自检 + 免手动确认）：
 * - 每次 apply 都跑一遍 `selfcheck`（用合成任务书验证打分/cap/阈值/否定指令/续接判定），
 *   结果写 boot.log，`status.mjs` 直接展示通过/失败——插件自己确认逻辑没被改坏；
 * - 配合 `stats.mjs --suggest`，日常不需要人工收样本或猜测。
 *
 * v0.5.0 完善（静默健康巡检）：
 * - 进程内每 `healthEveryMinutes`（默认 30）分钟静默做一次健康巡检：selfcheck +
 *   统计窗口内的 handler-error / verify 未应用 / select-failed / warming 次数，
 *   正常记 `health` 行、异常记 `alert` 行（都只写 boot.log，**不进会话**）；
 * - `status.mjs` 展示最近一次健康巡检与告警，配合外部 4 小时对话巡检实现「C+A」。
 *
 * v1.0.0（正式版）：
 * - 配置/日志字段/脚本参数冻结，不再做破坏性变更；
 * - 真实环境跑通：自动分档、cap 约束、主会话隔离、fork 续接保护、可解释日志、
 *   阈值校准、加载自检、静默健康巡检、隐私与分享支持全部就绪。
 *
 * v1.1.0（稳定性 + 隐私默认）：
 * - `decided` 与能力缓存落盘（`.auto-effort-state.json`）：热重载/重启后
 *   老会话不重复定档、首条消息不再冷启动 warming；
 * - 日志默认不写任务正文（`logHeadChars: 0`），分享更安全；
 * - 事件监听注册容错（记 `hook-warning` 不崩整个 apply）；
 * - `stats`/`status` 自动合并 `.1` 轮转日志。
 *
 * v1.2.0（DSH 兼容层 + 在线更新）：
 * - 字段/签名适配：effort 读取兼容 reasoningEffort/effort/reasoning.effort，
 *   provider/model 兼容嵌套 route，model.select 依次尝试三种签名；
 * - inbox 钩子缺失时的兜底：turn/start 从会话消息取任务书，延迟到发布结束后重新
 *   select（日志 via:"fallback"），并在健康巡检里报 `inbox-hook-missing`；
 * - 会话 origin/kind、isSeeded、depth、firstLiveSeq 等字段名都做了兼容读取；
 * - 在线更新：apply 时异步检查 npm latest，`update-available` 写 boot.log，
 *   `status.mjs` 展示；另提供 `update.mjs --check` 供用户手动检查。
 *
 * v1.2.1（更名）：
 * - 中文名改为「自动调节子代理推理强度」，英文名改为 **AutoEffort**（原 Subagent Effort）；
 * - 插件文件夹同步改名，包名/技术标识 `dsh-subagent-effort` 保持不变。
 *
 * v1.3.0（发布准备）：
 * - npm 包名改为 **auto-effort**（原 dsh-subagent-effort，短且好记）；
 * - 插件 id / cordis patch id 仍为 `dsh-subagent-effort`（保持 entryId 稳定，热重载不受影响）；
 * - 在线更新源改为 registry.npmjs.org/auto-effort。
 *
 * v1.3.1（正式发布）：
 * - 已发布 npm `auto-effort@1.3.0/1.3.1` 与 GitHub 仓库；
 * - package.json 补 homepage / repository / bugs，npm 页面可直接跳转源码。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = resolveLogDir(process.env.DSH_SUBAGENT_EFFORT_LOG_DIR);

export const name = "auto-effort";
const VERSION = "1.3.1";

/** 在线更新检查（v1.2.0）：默认查 npm registry 的 latest；可被 updateUrl 配置覆盖。 */
const DEFAULT_UPDATE_URL = "https://registry.npmjs.org/auto-effort/latest";
const UPDATE_TIMEOUT_MS = 4_000;
/** 价格/版本比较用的小工具。 */
function compareVersions(a, b) {
  const pa = String(a).split(".").map((value) => Number.parseInt(value, 10) || 0);
  const pb = String(b).split(".").map((value) => Number.parseInt(value, 10) || 0);
  for (let index = 0; index < Math.max(pa.length, pb.length); index += 1) {
    const left = pa[index] || 0;
    const right = pb[index] || 0;
    if (left > right) return 1;
    if (left < right) return -1;
  }
  return 0;
}

/** reasoning effort 台账：从低到高，用于夹取与就近对齐。 */
const EFFORT_RANK = Object.freeze({
  off: 0,
  none: 0,
  minimal: 1,
  min: 1,
  low: 2,
  medium: 3,
  mid: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  maximum: 6,
  ultra: 6,
  insane: 6,
});

/** 能力查询失败/为空时的重试间隔。 */
const CAPABILITY_RETRY_MS = 60_000;
/** agent/created 是 serial 事件（框架会 await 监听器），等能力查询的上限，不能无限拖。 */
const PREWARM_TIMEOUT_MS = 2_500;
/** 单个 JSONL 日志文件默认上限（配置 logMaxBytes 可覆盖），超过就轮转到 .1。 */
const DEFAULT_LOG_MAX_BYTES = 4 * 1024 * 1024;
/** 进程内状态上限，防止长跑进程无界增长。 */
const MAX_DECIDED_ENTRIES = 500;
const MAX_CAPABILITY_ENTRIES = 100;

/** 编排层在任务书末尾追加的固定交付引导块：不属于用户意图，打分前剥离。 */
const DELIVERY_GUIDANCE_PREFIX = "Your final answer is delivered automatically";

/** 输出约束：强约束（只要答案）压到 low；弱约束（只要方案/大纲）封顶 high。 */
const CAP_STRONG_RE = /只回答|只输出答案|只要(结论|答案)|仅回答|一句话|极简|\bjust (the )?answer\b|\bone[- ]?line\b|\btl;?dr\b|very brief/i;
const CAP_SOFT_RE = /只输出|只给出?|仅输出|只评估|只分析|只总结|只列|简短|简要|简述|简单说|不要展开|不用展开|outline only|plan only|no (code )?changes|just (a )?(plan|outline|summary)/i;

/**
 * 任务类型预设（v0.2.3）：调研/评审类任务通常「只看不做」，默认封顶 high；
 * 任务书里出现实现类动词（写/重构/修复/实现/迁移…）就不封顶——那说明真的要大干。
 */
const RESEARCH_RE = /调研|研究|调查|探索|考察|摸清|对比|比较|可行性|评估(现有|当前|一下|这些|代码|方案|项目|结构)|了解(一下)?|\bresearch\b|\binvestigat(e|ion|ing)\b|\bexplor(e|ation)\b|\bsurvey\b|\bcompare\b|\bassess(ment)?\b|\bdue diligence\b/i;
const REVIEW_RE = /审查|评审|复核|验收|代码检查|检查(一下)?(代码|实现|方案|逻辑)|\bcode review\b|\breview (the )?(code|pr|mr|changes?|implementation|design)\b|\baudit\b|\bcheck (the )?(code|implementation|design|logic)\b/i;
const IMPLEMENT_RE = /实现|开发|编写|写(一个|个|出|好|完|了)|重构|重写|改造|修复|修好|新增|添加|加入|上线|发布|部署|迁移|升级|集成|接入|搭建|落地|实施|\bimplement\b|\bbuild\b|\bcreate (a|an)\b|\brefactor\b|\brewrit(e|ing)\b|\bfix(es|ed|ing)?\b|\badd (a|an|support)\b|\bmigrat(e|ion|ing)\b|\bupgrad(e|ing)\b|\bintegrat(e|ion|ing)\b|\bdeploy(ment|ing)?\b|\bscaffold\b|\bset ?up\b/i;

/** effort 台账反查：rank → 规范 id，仅用于日志 target 字段。 */
const RANK_IDS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * 默认「分数 → 目标档」阈值（v0.2.4 起可被 thresholds 配置覆盖）：
 * 分数达到 min 就从该档起步，逐行向上取；低于第一行 → minimal。
 * 与 v0.2.3 的固定映射完全等价（≤0 minimal / 1–2 medium / 3–5 high / ≥6 max）。
 */
const DEFAULT_THRESHOLDS = Object.freeze([
  { rank: EFFORT_RANK.medium, min: 1 },
  { rank: EFFORT_RANK.high, min: 3 },
  { rank: EFFORT_RANK.max, min: 6 },
]);

/* ------------------------------------------------------------------ *
 * 打分表
 * 信号按「行」计分：每行最多命中一次；不同行可以叠加（设计+重构+规模）。
 * ------------------------------------------------------------------ */
const SIGNALS = [
  { tag: "design", weight: 3, re: /架构设计|系统设计|总体设计|技术选型|技术方案|技术栈|方案对比|权衡|设计规范|组件库规范|设计体系|领域模型|数据模型设计|\barchitecture\b|\bsystem design\b|\btechnical (design|plan)\b|\btrade-?offs?\b|\bdesign system\b|\bdesign spec\b|\bcomponent library\b|\bdomain model\b|\bdata model(ing)? design\b|\btech(nology)? (selection|stack)\b/i },
  { tag: "concurrency", weight: 3, re: /并发|死锁|竞态|锁竞争|线程安全|内存泄漏|内存泄露|性能瓶颈|性能调优|性能优化|OOM|内存占用|\bconcurren(t|cy)\b|\brace conditions?\b|\bdeadlocks?\b|\block contention\b|\bthread safety\b|\bmemory leaks?\b|\bperformance bottlenecks?\b|\bbottlenecks?\b|\bprofil(e|ing)\b|\bOOM\b/i },
  { tag: "refactor", weight: 2, re: /重构|重写|模块化改造|拆分模块|大规模改动|迁移|\brefactor(ing|s)?\b|\brewrit(e|ing|es)?\b|\brestructure\b|\bmodulari[sz](e|ation)\b|\blarge-?scale changes?\b|\bmigrat(e|ion|ing)\b|\bupgrade\b|\bporting?\b/i },
  { tag: "scale", weight: 2, re: /多文件|多个文件|批量修改|大量文件|(\d{2,})\s*个?\s*(页面|文件|模块|组件|接口|类|函数|单元)|\bmulti-?files?\b|\bmultiple files\b|\bbatch (modify|edit|changes?)\b|(\d{2,})\s+(pages?|files?|modules?|components?|endpoints?|functions?|classes?)\b/i },
  { tag: "cross-stack", weight: 2, re: /前后端|对接后端|后端接口|接口联调|对接\s*(API|api|后端|服务端|接口)|\bfull-?stack\b|\bfrontend and backend\b|\bbackend (api|endpoint|integration)\b|\bintegrat(e|ion) with (the )?(backend|api|server)\b|\bintegrat(e|ion)\b/i },
  { tag: "new-feature", weight: 2, re: /新功能|功能模块|新增功能|添加功能|加(一个)?\s*(分页|筛选|搜索|导出|上传|下载|登录|注册|支付|排序)|实现\s*(一个|一套)?\s*(模块|功能|页面)|\bnew features?\b|\bfeature (module|toggle)\b|\badd (pagination|filtering|search|export|upload|download|login|register|payment|sorting)\b|\bimplement (a|an) (module|feature|page)\b/i },
  { tag: "impl", weight: 1, re: /写(一个|个)?[^。；;\n]{0,10}(页面|页|组件|接口|表单|样式|弹窗|动画)|新增页面|改样式|调整样式|写样式|实现\s*(一个|个)?\s*(页面|组件|接口|表单)|\bwrite (a|an) (page|component|endpoint|form)\b|\bimplement (a|an) (page|component|form)\b|\bbuild (a|an) (page|component|form)\b|\b(scaffold|bootstrap|deploy|ship)\b/i },
  { tag: "bugfix", weight: 1, re: /修(复|改|好)?[^。；;\n]{0,6}(bug|缺陷|问题|错误|报错)|bug|报错|异常|排查|定位问题|crash|崩溃|\bfix(es|ing)?\b|\bdebug(ging)?\b|\btroubleshoot(ing)?\b|\binvestigate\b|\bcrash(es|ing)?\b/i },
  // 分析/评审类：多半只需要看和判断，不要按实现类抬太高。
  { tag: "analysis", weight: 1, re: /评估|分析|审计|代码审查|代码评审|\breview\b|\baudit\b|\bdiagnos(e|is)\b|\bassess(ment)?\b/i },
  // 验收/核对类（v0.2.5）：「检查点」是 checkpoint，不是验收，排除掉（v0.2.6）。
  { tag: "verify", weight: 1, re: /验收|复验|核对|校验|验证|检查(?!点)|\bverify\b|\bvalidate\b|\bcheck\b/i },
  // 任务板引用（v0.2.5/0.2.6）：出现 task-N / 任务 N 就说明是具体派单，+1。
  { tag: "task-ref", weight: 1, re: /task[-\s]?#?\d+|任务\s*[-\s]?[0-9]+|\btask\s*#\d+/i },
  // 带明确规格的需求书（v0.2.6）：用户需求 / 验收标准 / 复现步骤 / 反例 / 二审。
  { tag: "spec", weight: 1, re: /用户需求|产品需求|需求文档|验收标准|复现步骤|复现路径|反例|二审|回归用例/i },
  // 修改/修复 + 对象（v0.2.5/0.2.6）：含单字「改」和目录/路径，修普通改动任务。
  { tag: "edit-work", weight: 1, re: /(修改|修复|调整|改动|补齐|完善|修正|替换|更新|改)[^。；;\n]{0,12}(这个|该|此|现有|当前|相关|共享|必要|隔离)?(模块|组件|文件|接口|功能|页面|代码|测试|脚本|配置|逻辑|方法|函数|样式|布局|文档|目录|路径|文件夹)/i },
  { tag: "test", weight: 1, re: /写测试|加测试|补测试|单元测试|集成测试|测试用例|e2e|\bwrite tests?\b|\badd tests?\b|\bunit tests?\b|\bintegration tests?\b|\btest cases?\b|\be2e\b/i },
  { tag: "config", weight: 1, re: /改配置|修改配置|配置文件|环境变量|部署配置|\bCI\b|工作流|\bconfig(uration)? (file|change)s?\b|\benvironment variables?\b|\bdeploy(ment)? config\b|\bCI (pipeline|workflow)\b|\bworkflows?\b/i },
  { tag: "docs", weight: 1, re: /写文档|补文档|说明文档|README|加注释|写注释|\bdocument(ation)?\b|\bREADME\b|\badd comments?\b/i },
  // 纯读代码/列接口类：只打标签、不加分（读取任务应停在最低档，不要因为“读”被推高）。
  { tag: "read-code", weight: 0, re: /看下?代码|读下?代码|看代码|读取|读一下|怎么用|如何用|用法|调用方式|入口在哪|示例代码|工作原理|列出|导出函数|函数签名|\bread\b[\s\S]{0,60}?\bfiles?\b|\blist (the )?(exported )?(functions?|signatures?|parameters?)\b|\bhow (does|do|to) [\s\S]{0,40}?\bwork\b|\busage\b|\bexample code\b|\bentry ?points?\b|\bexplain (me )?(how|what)\b|\bwalk me through\b|\bwhat does [\s\S]{0,30}?\bdo\b|\bwhere is\b/i },
];

/** 整句寒暄：直接最低档。 */
const GREETING_RE = /^\s*(你好|您好|hi|hello|嗨|在吗|谢谢|谢了|继续|ok|okay|好的|嗯|收到|明白|开始吧|thanks|thank you|continue|sure|got it|go on|好的呀)[\s!！。.,，~～…]*$/i;

/**
 * 续接消息（v0.2.5）：seeded/已存在会话收到这类消息时保持继承档，不重新打分。
 * 典型场景：DSH 重启后内存决定表丢失，原本 high 档的会话收到「已断点续接…」被误降到 low。
 */
const CONTINUATION_RE = /已断点续接|断点续接|继续(上次|上一轮|上一次|未完成|之前)|接着(做|干|改|写|完成)|上一轮|上次(的)?(任务|进度|改动|工作|结果)|恢复(任务|进度|工作)|接续|\bresume\b|\bcontinue\b|\bpick up\b|carry on/i;

/* ------------------------------------------------------------------ *
 * 日志：JSONL，一行一个事件；写不进去也绝不影响主流程。
 * ------------------------------------------------------------------ */
function resolveLogDir(override) {
  if (typeof override === "string" && override.trim() !== "") {
    try {
      return path.resolve(override.trim());
    } catch {
      /* 落到插件目录 */
    }
  }
  return PLUGIN_DIR;
}

function nowIso() {
  return new Date().toISOString();
}

function errText(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  try {
    return String(error);
  } catch {
    return "unknown error";
  }
}

function logMaxBytesOf(cfg) {
  const value = cfg && cfg.logMaxBytes;
  return Number.isFinite(value) && value >= 1024 ? Math.floor(value) : DEFAULT_LOG_MAX_BYTES;
}

function rotateLogIfNeeded(fullPath, maxBytes) {
  try {
    const stat = fs.statSync(fullPath);
    if (stat.size <= maxBytes) return;
    const backup = `${fullPath}.1`;
    try {
      fs.rmSync(backup, { force: true });
    } catch {
      /* 老备份删不掉就放弃轮转 */
    }
    fs.renameSync(fullPath, backup);
  } catch {
    /* 文件不存在或没权限：继续追加即可 */
  }
}

function writeJsonl(file, entry, cfg) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const fullPath = path.join(LOG_DIR, file);
    rotateLogIfNeeded(fullPath, logMaxBytesOf(cfg));
    fs.appendFileSync(fullPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    /* 日志是旁路，不能影响插件主流程 */
  }
}

function bootLine(cfg, entry) {
  if (cfg && cfg.log === false && entry.kind !== "module-eval") return;
  writeJsonl("boot.log", { t: nowIso(), ...entry }, cfg);
}

function decisionLine(cfg, entry) {
  if (cfg && cfg.log === false) return;
  writeJsonl("decisions.log", { t: nowIso(), ...entry }, cfg);
}

/* ------------------------------------------------------------------ *
 * 决策/能力持久化（v1.1.0）：热重载/重启后不丢 decided 与能力缓存，
 * 老会话不会被重新定档、重启后也不再冷启动 warming。
 * 状态文件默认放在日志目录，很小（最多 500 条），原子写。
 * ------------------------------------------------------------------ */
const STATE_FILE_NAME = ".auto-effort-state.json";
const LEGACY_STATE_FILE_NAMES = [".dsh-subagent-effort-state.json"];
const STATE_VERSION = 1;
/** 能力缓存的持久化 TTL：超过就丢弃，避免模型能力变更后用到旧数据。 */
const CAPABILITY_TTL_MS = 24 * 60 * 60 * 1000;

function stateFilePath() {
  return path.join(LOG_DIR, STATE_FILE_NAME);
}

/** v1.3.0：老包名时期的状态文件迁移到新文件名（只做一次、失败忽略）。 */
function migrateLegacyStateFile() {
  const target = stateFilePath();
  try {
    if (fs.existsSync(target)) return;
    for (const legacyName of LEGACY_STATE_FILE_NAMES) {
      const legacy = path.join(LOG_DIR, legacyName);
      if (fs.existsSync(legacy)) {
        fs.renameSync(legacy, target);
        return;
      }
    }
  } catch {
    /* 迁移失败不影响主流程 */
  }
}

function loadPersistedState(cfg, state) {
  const stats = { decided: 0, capabilities: 0, dropped: 0 };
  if (cfg && cfg.persist === false) return stats;
  try {
    const raw = fs.readFileSync(stateFilePath(), "utf8");
    const data = JSON.parse(raw);
    if (!data || data.version !== STATE_VERSION) return stats;
    if (data.decided && typeof data.decided === "object") {
      for (const [sessionId, record] of Object.entries(data.decided)) {
        if (!record || typeof record !== "object") continue;
        if (typeof record.effort !== "string" && record.keep !== true) continue;
        state.decided.set(sessionId, {
          effort: record.effort,
          keep: record.keep === true || record.effort === undefined,
          route: record.route,
          at: typeof record.at === "number" ? record.at : Date.now(),
        });
        stats.decided += 1;
      }
      pruneMap(state.decided, MAX_DECIDED_ENTRIES);
    }
    if (data.capabilities && typeof data.capabilities === "object") {
      const now = Date.now();
      for (const [route, cap] of Object.entries(data.capabilities)) {
        if (!cap || !Array.isArray(cap.efforts)) continue;
        const at = typeof cap.at === "number" ? cap.at : 0;
        if (now - at > CAPABILITY_TTL_MS) {
          stats.dropped += 1;
          continue;
        }
        state.capabilities.set(route, {
          state: "ready",
          efforts: cap.efforts.filter((item) => item && typeof item.id === "string").map((item) => ({ id: item.id, rank: item.rank })),
          defaultEffort: cap.defaultEffort ?? null,
          modelName: cap.modelName ?? null,
          at,
        });
        bootLine(cfg, {
          kind: "capability",
          route,
          modelName: cap.modelName ?? null,
          efforts: state.capabilities.get(route).efforts.map((item) => item.id),
          defaultEffort: cap.defaultEffort ?? null,
          source: "persisted",
        });
        stats.capabilities += 1;
      }
      pruneMap(state.capabilities, MAX_CAPABILITY_ENTRIES);
    }
  } catch {
    /* 没有状态文件/损坏：从零开始即可 */
  }
  return stats;
}

function persistState(cfg, state) {
  if (cfg && cfg.persist === false) return;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const decided = {};
    for (const [sessionId, record] of state.decided) {
      decided[sessionId] = { effort: record.effort, keep: record.keep === true || undefined, route: record.route, at: record.at };
    }
    const capabilities = {};
    for (const [route, cap] of state.capabilities) {
      if (cap && cap.state === "ready") capabilities[route] = { efforts: cap.efforts, defaultEffort: cap.defaultEffort, modelName: cap.modelName, at: cap.at };
    }
    const payload = { version: STATE_VERSION, savedAt: nowIso(), decided, capabilities };
    const target = stateFilePath();
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload), "utf8");
    fs.renameSync(tmp, target);
  } catch {
    /* 持久化失败不影响主流程 */
  }
}

// 模块求值即落痕：证明插件文件真的被 import 过。
writeJsonl("boot.log", { t: nowIso(), kind: "module-eval", pid: process.pid, dir: PLUGIN_DIR, version: VERSION });

/* ------------------------------------------------------------------ *
 * 服务懒取：不写 export const inject（服务名对不上时 cordis 会静默跳过）。
 * ------------------------------------------------------------------ */
function svc(ctx, serviceName) {
  try {
    if (typeof ctx.get === "function") {
      const value = ctx.get(serviceName);
      if (value !== undefined) return value;
    }
  } catch {
    /* 继续尝试属性访问 */
  }
  try {
    const value = ctx[serviceName];
    if (value !== undefined) return value;
  } catch {
    /* 服务还没挂载 */
  }
  return undefined;
}

function rankOf(effortId) {
  if (typeof effortId !== "string") return undefined;
  return EFFORT_RANK[effortId.trim().toLowerCase()];
}

/* ------------------------------------------------------------------ *
 * 环境变量覆盖（v0.2.3）：DSH_SUBAGENT_EFFORT_<KEY>，优先级高于配置。
 * 环境变量在进程启动时读取，因此改完要重启 DSH 才生效（配置文件同理）。
 * ------------------------------------------------------------------ */
const ENV_PREFIX = "DSH_SUBAGENT_EFFORT_";
const ENV_SUFFIX = Object.freeze({
  enabled: "ENABLED",
  minEffort: "MIN",
  maxEffort: "MAX",
  fallbackEffort: "FALLBACK",
  seededScoring: "SEEDED_SCORING",
  seededMinChars: "SEEDED_MIN_CHARS",
  log: "LOG",
  logMaxBytes: "LOG_MAX_BYTES",
  logHeadChars: "LOG_HEAD_CHARS",
  healthCheck: "HEALTH_CHECK",
  healthEveryMinutes: "HEALTH_EVERY_MINUTES",
  persist: "PERSIST",
  compatFallback: "COMPAT_FALLBACK",
  updateCheck: "UPDATE_CHECK",
  taskTypeCaps: "TASK_TYPE_CAPS",
  thresholds: "THRESHOLDS",
  continuationKeep: "CONTINUATION_KEEP",
});

function readEnvOverrides() {
  const values = {};
  const names = {};
  const warnings = [];
  const parseBool = (raw) => {
    if (/^(1|true|yes|on)$/i.test(raw)) return true;
    if (/^(0|false|no|off)$/i.test(raw)) return false;
    return undefined;
  };
  const parseInteger = (raw) => {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
  };
  const parseEffort = (raw) => {
    const key = raw.toLowerCase();
    return rankOf(key) === undefined ? undefined : key;
  };
  for (const [key, suffix] of Object.entries(ENV_SUFFIX)) {
    const fullName = ENV_PREFIX + suffix;
    const raw = process.env[fullName];
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const trimmed = raw.trim();
    let value;
    if (key === "thresholds") {
      // 环境变量是字符串，阈值表用 JSON 对象表达：{"high": 3, "max": 6}
      try {
        value = JSON.parse(trimmed);
      } catch {
        value = undefined;
      }
    } else if (key === "enabled" || key === "seededScoring" || key === "log" || key === "taskTypeCaps" || key === "continuationKeep" || key === "healthCheck" || key === "persist" || key === "compatFallback" || key === "updateCheck") value = parseBool(trimmed);
    else if (key === "seededMinChars" || key === "logMaxBytes" || key === "logHeadChars" || key === "healthEveryMinutes") value = parseInteger(trimmed);
    else value = parseEffort(trimmed);
    if (value === undefined) {
      warnings.push(`环境变量 ${fullName}=${JSON.stringify(raw)} 无效，已忽略`);
      continue;
    }
    values[key] = value;
    names[fullName] = value;
  }
  return { values, names, warnings };
}

/**
 * thresholds 校验/归一化：接受 {档位: 最低分} 对象或 JSON 字符串；
 * 非法条目忽略（写 warning），最终按 rank 升序。空表 → 默认表。
 */
function normalizeThresholds(value, warnings) {
  const copyDefault = () => DEFAULT_THRESHOLDS.map((row) => ({ ...row }));
  if (value === undefined || value === null || value === "") return copyDefault();
  let raw = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      warnings.push(`thresholds 不是合法 JSON（${JSON.stringify(value)}），已回退默认阈值`);
      return copyDefault();
    }
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("thresholds 需要 {档位: 最低分} 形式的对象，已回退默认阈值");
    return copyDefault();
  }
  const rows = [];
  for (const [effort, min] of Object.entries(raw)) {
    const rank = rankOf(effort);
    const score = Number(min);
    if (rank === undefined || !Number.isFinite(score) || score < 0) {
      warnings.push(`thresholds 条目无效：${JSON.stringify(effort)}=${JSON.stringify(min)}，已忽略`);
      continue;
    }
    rows.push({ rank, min: Math.floor(score) });
  }
  rows.sort((a, b) => a.rank - b.rank);
  return rows.length > 0 ? rows : copyDefault();
}

function normalizeConfig(raw, envValues = {}) {
  const cfg = { ...(raw && typeof raw === "object" ? raw : {}), ...envValues };
  const warnings = [];
  const canonical = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const pickEffort = (key, fallback) => {
    const value = cfg[key];
    if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) return fallback;
    const normalized = String(value).trim().toLowerCase();
    if (rankOf(normalized) === undefined) {
      warnings.push(`未知档位 ${key}="${String(value)}"（可用：${canonical.join(" / ")}），已回退 ${fallback}`);
      return fallback;
    }
    return normalized;
  };
  const pickCount = (key, fallback) => {
    const value = cfg[key];
    if (value === undefined || value === null || value === "") return fallback;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) {
      warnings.push(`${key} 需要 ≥ 0 的数字，已回退 ${fallback}`);
      return fallback;
    }
    return Math.floor(n);
  };
  const pickBytes = (key, fallback) => {
    const value = cfg[key];
    if (value === undefined || value === null || value === "") return fallback;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 1024) {
      warnings.push(`${key} 需要 ≥ 1024 的字节数（默认 ${fallback}），已回退 ${fallback}`);
      return fallback;
    }
    return Math.floor(n);
  };
  const config = {
    enabled: cfg.enabled !== false,
    onlySubagents: cfg.onlySubagents !== false,
    minEffort: pickEffort("minEffort", "minimal"),
    maxEffort: pickEffort("maxEffort", "max"),
    fallbackEffort: pickEffort("fallbackEffort", "medium"),
    seededScoring: cfg.seededScoring !== false,
    seededMinChars: pickCount("seededMinChars", 16),
    continuationKeep: cfg.continuationKeep !== false,
    log: cfg.log !== false,
    logMaxBytes: pickBytes("logMaxBytes", DEFAULT_LOG_MAX_BYTES),
    logHeadChars: Math.min(1000, pickCount("logHeadChars", 0)),
    persist: cfg.persist !== false,
    compatFallback: cfg.compatFallback !== false,
    updateCheck: cfg.updateCheck !== false,
    updateUrl: typeof cfg.updateUrl === "string" && cfg.updateUrl.trim() !== "" ? cfg.updateUrl.trim() : DEFAULT_UPDATE_URL,
    healthCheck: cfg.healthCheck !== false,
    healthEveryMinutes: Math.max(1, pickCount("healthEveryMinutes", 30)),
    taskTypeCaps: cfg.taskTypeCaps !== false,
    thresholds: normalizeThresholds(cfg.thresholds, warnings),
    warnings,
  };
  if ((rankOf(config.minEffort) ?? 1) > (rankOf(config.maxEffort) ?? 6)) {
    warnings.push(`minEffort(${config.minEffort}) 高于 maxEffort(${config.maxEffort})，夹取区间将按反序处理`);
  }
  return config;
}

/**
 * 加载自检（v0.4.0）：用合成任务驱动真实打分/cap/阈值/否定/续接逻辑，
 * 任何一条不符合预期就记 selfcheck 失败，便于 status.mjs 第一时间发现回归。
 */
function runSelfCheck(cfg) {
  const checks = [];
  const expect = (name, ok, detail) => checks.push({ name, pass: Boolean(ok), detail });
  try {
    const read = scoreTask("读取这三个文件，把导出函数和参数列出来");
    expect("read-task-low", read.score === 0 && read.tags.includes("read-code"), `score=${read.score}`);
    const design = scoreTask("设计并落地一套组件库规范，重构现有 20 个页面");
    expect("design-task-high", design.score >= 6 && design.tags.includes("design"), `score=${design.score}`);
    const english = scoreTask("refactor the billing module across 12 files and fix a race condition");
    expect("english-task", english.score >= 5 && english.tags.includes("refactor"), `score=${english.score}`);
    expect("brief-cap", capRankOf("只回答：要重构吗？")?.rank === EFFORT_RANK.low);
    expect("research-cap", taskTypeCap("调研现有模块的架构，不要修改任何文件", { ...cfg, taskTypeCaps: true })?.tag === "research-cap");
    expect("negation-strip", !scoreTask("只读任务（不要修改任何文件）：读取 package.json 的 version").tags.includes("edit-work"));
    const defaults = { thresholds: DEFAULT_THRESHOLDS };
    expect(
      "thresholds",
      targetRankOf(0, defaults) === EFFORT_RANK.minimal &&
        targetRankOf(1, defaults) === EFFORT_RANK.medium &&
        targetRankOf(3, defaults) === EFFORT_RANK.high &&
        targetRankOf(6, defaults) === EFFORT_RANK.max,
    );
    expect("continuation", CONTINUATION_RE.test("已断点续接 task-8"));
  } catch (error) {
    expect("exception", false, errText(error));
  }
  return { pass: checks.every((entry) => entry.pass), checks: checks.length, failed: checks.filter((entry) => !entry.pass).map((entry) => entry.name) };
}

/* ------------------------------------------------------------------ *
 * 会话 / 代理读取
 * ------------------------------------------------------------------ */
function sessionOrigin(session) {
  try {
    const header = session && typeof session === "object" ? session.header : undefined;
    const origin = header && typeof header === "object" ? header.origin : undefined;
    if (typeof origin === "string") {
      // v1.2.0 兼容：DSH 若把 origin 值改成 child-agent / delegate 之类，仍归一为 subagent。
      return /^(sub-?agent|child-?agent|delegat)/i.test(origin) ? "subagent" : origin;
    }
    const fallback = session && typeof session === "object" ? session.origin : undefined;
    if (typeof fallback === "string") {
      return /^(sub-?agent|child-?agent|delegat)/i.test(fallback) ? "subagent" : fallback;
    }
    // v1.2.0 兼容：DSH 若把 origin 换成 kind/agentKind/role/agentType，也识别为子代理。
    if (header && typeof header === "object") {
      const labels = [header.kind, header.agentKind, header.role, header.agentType, header.sessionType];
      for (const label of labels) {
        if (typeof label === "string" && /^(sub-?agent|child-?agent|delegat)/i.test(label)) return "subagent";
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function sessionHeaderOf(session) {
  try {
    const header = session && typeof session === "object" ? session.header : undefined;
    return header && typeof header === "object" ? header : {};
  } catch {
    return {};
  }
}

function depthOf(session) {
  const header = sessionHeaderOf(session);
  const depth = header.delegationDepth ?? header.depth;
  return typeof depth === "number" ? depth : undefined;
}

function isSeededSession(session) {
  const header = sessionHeaderOf(session);
  return header.isSeeded === true || header.seeded === true || header.forked === true;
}

/**
 * 续跑（resume/restore）出来的子代理会话在构造时就带着既有历史：
 * firstLiveSeq > 0。新派发的子代理会话 firstLiveSeq 为 0。
 * 这类会话不去猜档位，保持它原来的选择。
 */
function hasPriorHistory(session) {
  if (!session || typeof session !== "object") return false;
  const candidates = [session.firstLiveSeq, session.firstLiveSequence, session.liveSeqStart];
  return candidates.some((value) => typeof value === "number" && value > 0);
}

function sessionIdOf(session) {
  try {
    const id = session && session.id;
    if (typeof id === "string") return id;
    if (id != null) return String(id);
  } catch {
    /* 忽略 */
  }
  return "<unknown>";
}

function currentSelection(agent) {
  try {
    const model = agent && agent.model;
    if (!model || typeof model.current !== "function") return undefined;
    const selection = model.current();
    if (!selection || typeof selection !== "object") return undefined;
    // v1.2.0：provider/model 允许嵌套在 route 里，effort 字段由 effortFromSelection 兜底。
    const route = routeFieldsOf(selection);
    if (!route) return undefined;
    return selection;
  } catch {
    return undefined;
  }
}

function routeOf(selection) {
  return `${selection.provider}/${selection.model}`;
}

function findAgent(agents, sessionId) {
  try {
    if (agents && typeof agents.get === "function") {
      const agent = agents.get(sessionId);
      if (agent) return agent;
    }
  } catch {
    /* 继续扫列表 */
  }
  try {
    const list = agents && typeof agents.list === "function" ? agents.list() : [];
    for (const agent of list || []) {
      if (agent && agent.session && agent.session.id === sessionId) return agent;
    }
  } catch {
    /* 放弃 */
  }
  return undefined;
}

/* ------------------------------------------------------------------ *
 * 文本与打分
 * ------------------------------------------------------------------ */
/** 去掉编排层追加的交付引导（可能是单独文本块，也可能拼在同一块末尾）。 */
function stripDeliveryGuidance(text) {
  if (typeof text !== "string") return "";
  const index = text.indexOf(DELIVERY_GUIDANCE_PREFIX);
  return index >= 0 ? text.slice(0, index).trim() : text.trim();
}

function textOf(content) {
  if (typeof content === "string") return stripDeliveryGuidance(content);
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type !== "text" || typeof block.text !== "string") continue;
    if (block.text.trimStart().startsWith(DELIVERY_GUIDANCE_PREFIX)) continue;
    parts.push(block.text);
  }
  return stripDeliveryGuidance(parts.join("\n"));
}

/**
 * 否定指令剥离（v0.2.8）：「不要修改任何文件」「无需改动」「别动代码」「禁止编辑」
 * 不是要做这些动作，打分/类型判定前先替换成空格，避免把只读任务误判成改动任务。
 */
const NEGATED_ACTION_RE = /(不要|不用|无需|不必|别|勿|禁止|严禁|不得|不许|不可|no need to|do not|don't|never)[\s\S]{0,6}?(修改|改动|改|修复|动|编辑|重写|rewrite|modify|change|edit)\S{0,6}/gi;

function stripNegatedActions(text) {
  return typeof text === "string" ? text.replace(NEGATED_ACTION_RE, " ") : "";
}

function scoreTask(text) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  const chars = trimmed.length;
  if (!trimmed) return { score: 0, tags: ["fallback"], chars: 0, greeting: false, signals: [], lengthBonus: 0 };
  if (GREETING_RE.test(trimmed)) return { score: 0, tags: ["greeting"], chars, greeting: true, signals: [], lengthBonus: 0 };
  const scorable = stripNegatedActions(trimmed);
  const tags = [];
  const signals = [];
  let score = 0;
  for (const signal of SIGNALS) {
    if (signal.re.test(scorable)) {
      tags.push(signal.tag);
      score += signal.weight;
      signals.push({ tag: signal.tag, weight: signal.weight });
    }
  }
  let lengthBonus = 0;
  if (chars > 4000) lengthBonus = 2;
  else if (chars > 1200) lengthBonus = 1;
  score += lengthBonus;
  return { score, tags, chars, greeting: false, signals, lengthBonus };
}

function targetRankOf(score, cfg) {
  const table = cfg && Array.isArray(cfg.thresholds) && cfg.thresholds.length > 0 ? cfg.thresholds : DEFAULT_THRESHOLDS;
  let target = EFFORT_RANK.minimal;
  for (const row of table) {
    if (score >= row.min) target = row.rank;
    else break;
  }
  return target;
}

function headOf(text, limit = 160) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

/**
 * 日志用任务书摘要：logHeadChars 默认 0（隐私优先，不落盘任务书正文）；
 * 需要排障时设成 160 之类，仍不会把整篇任务书写进日志。
 */
function headOfText(cfg, text) {
  const limit = cfg && Number.isFinite(cfg.logHeadChars) ? cfg.logHeadChars : 0;
  return limit > 0 ? headOf(text, limit) : undefined;
}

/** 输出约束 → 允许的最高档位；null 表示没有约束。 */
function capRankOf(text) {
  if (typeof text !== "string" || text.trim() === "") return null;
  if (CAP_STRONG_RE.test(text)) return { rank: EFFORT_RANK.low, tag: "brief-cap" };
  if (CAP_SOFT_RE.test(text)) return { rank: EFFORT_RANK.high, tag: "plan-cap" };
  return null;
}

/** rank → 规范档位 id（只用于日志可读性）。 */
function idForRank(rank) {
  if (typeof rank !== "number" || !Number.isFinite(rank)) return null;
  const index = Math.max(0, Math.min(RANK_IDS.length - 1, Math.round(rank)));
  return RANK_IDS[index];
}

/** 任务类型 → 预设 cap（null 表示不封顶）。有实现类动词时取消预设。 */
function taskTypeCap(text, cfg) {
  if (!cfg.taskTypeCaps || typeof text !== "string" || text.trim() === "") return null;
  if (IMPLEMENT_RE.test(stripNegatedActions(text))) return null;
  if (RESEARCH_RE.test(text)) return { rank: EFFORT_RANK.high, tag: "research-cap" };
  if (REVIEW_RE.test(text)) return { rank: EFFORT_RANK.high, tag: "review-cap" };
  return null;
}

/* ------------------------------------------------------------------ *
 * 模型能力（reasoning efforts）缓存
 * ------------------------------------------------------------------ */
function extractEfforts(info) {
  const raw = info && info.reasoning && Array.isArray(info.reasoning.efforts) ? info.reasoning.efforts : [];
  const efforts = [];
  const seen = new Set();
  for (const entry of raw) {
    const id = typeof entry === "string" ? entry : entry && typeof entry.id === "string" ? entry.id : undefined;
    if (!id) continue;
    const key = id.trim().toLowerCase();
    const rank = EFFORT_RANK[key];
    if (rank === undefined || seen.has(key)) continue;
    seen.add(key);
    efforts.push({ id, rank });
  }
  efforts.sort((a, b) => a.rank - b.rank);
  return efforts;
}

function capabilitySkipReason(cap) {
  if (!cap) return "warming";
  if (cap.state === "ready") return null;
  const age = Date.now() - (cap.at || 0);
  if (cap.state === "empty" && age <= CAPABILITY_RETRY_MS) return "no-reasoning";
  if (cap.state === "error" && age <= CAPABILITY_RETRY_MS) return "capability-failed";
  return "warming";
}

async function warmCapability(cfg, state, llm, route, selection, source = "unknown") {
  if (state.inFlight.has(route)) return;
  state.inFlight.add(route);
  try {
    if (!llm || typeof llm.resolveModelInfo !== "function") {
      throw new Error("llm.resolveModelInfo is unavailable");
    }
    const info = await llm.resolveModelInfo(selection.provider, selection.model);
    const efforts = extractEfforts(info);
    const defaultEffort = info && info.reasoning ? info.reasoning.defaultEffort ?? null : null;
    const modelName = info && typeof info.name === "string" ? info.name : null;
    if (efforts.length === 0) {
      state.capabilities.set(route, { state: "empty", at: Date.now(), efforts: [], defaultEffort, modelName });
      bootLine(cfg, { kind: "capability", route, modelName, efforts: [], defaultEffort, reason: "no-reasoning-efforts", source });
      return;
    }
    state.capabilities.set(route, { state: "ready", at: Date.now(), efforts, defaultEffort, modelName });
    bootLine(cfg, { kind: "capability", route, modelName, efforts: efforts.map((item) => item.id), defaultEffort, source });
  } catch (error) {
    state.capabilities.set(route, { state: "error", at: Date.now(), error: errText(error) });
    bootLine(cfg, { kind: "capability-failed", route, error: errText(error), source });
  } finally {
    state.inFlight.delete(route);
    pruneMap(state.capabilities, MAX_CAPABILITY_ENTRIES);
    persistState(cfg, state);
  }
}

/** 给 promise 加超时：serial 事件里 await 预热，绝不能无限拖住创建。 */
function withTimeout(promise, ms) {
  let timer;
  const settled = promise.then(() => true, () => true);
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    if (timer && typeof timer.unref === "function") timer.unref();
  });
  return Promise.race([settled, timeout]).finally(() => clearTimeout(timer));
}

function pruneMap(map, max) {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * 想要的目标档 → 夹进 [minEffort, maxEffort] → 对齐到候选里最近的真实档位。
 * 平票默认取更高档（宁高勿低，避免把任务压到做不完）；
 * 命中输出约束（preferDown）时改为取更低档，避免 cap 被“就近取高”抵消。
 */
function chooseEffort(cfg, efforts, wantedRank, preferDown = false) {
  if (!Array.isArray(efforts) || efforts.length === 0) return null;
  const configuredMin = rankOf(cfg.minEffort) ?? EFFORT_RANK.minimal;
  const configuredMax = rankOf(cfg.maxEffort) ?? EFFORT_RANK.max;
  const lo = Math.min(configuredMin, configuredMax);
  const hi = Math.max(configuredMin, configuredMax);
  const target = Math.max(lo, Math.min(hi, wantedRank));
  const inRange = efforts.filter((item) => item.rank >= lo && item.rank <= hi);
  const pool = inRange.length > 0 ? inRange : efforts;
  let best = null;
  for (const item of pool) {
    if (best === null) {
      best = item;
      continue;
    }
    const distance = Math.abs(item.rank - target);
    const bestDistance = Math.abs(best.rank - target);
    const tieBetter = preferDown ? item.rank < best.rank : item.rank > best.rank;
    if (distance < bestDistance || (distance === bestDistance && tieBetter)) best = item;
  }
  return best ? best.id : null;
}

function pickSupported(efforts, wanted) {
  if (typeof wanted !== "string") return null;
  const key = wanted.trim().toLowerCase();
  const hit = efforts.find((item) => item.id.toLowerCase() === key);
  return hit ? hit.id : null;
}

/* ------------------------------------------------------------------ *
 * 兼容层（v1.2.0）：DSH 若改字段名/签名/事件语义，尽量在这里兜住，
 * 而不是让整个插件静默失效。
 * ------------------------------------------------------------------ */

/** 读取模型选择里的理性档位，兼容 reasoningEffort / reasoning_effort / effort / reasoning.effort。 */
function effortFromSelection(selection) {
  if (!selection || typeof selection !== "object") return null;
  const candidates = [
    selection.reasoningEffort,
    selection.reasoning_effort,
    selection.effort,
    selection.reasoning && selection.reasoning.effort,
    selection.reasoning && selection.reasoning.effortId,
  ];
  for (const value of candidates) {
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return null;
}

/** 选择对象里的 provider/model，兼容嵌套 route 结构。 */
function routeFieldsOf(selection) {
  if (!selection || typeof selection !== "object") return null;
  const route = selection.route && typeof selection.route === "object" ? selection.route : undefined;
  const provider = typeof selection.provider === "string" ? selection.provider : route && typeof route.provider === "string" ? route.provider : undefined;
  const model = typeof selection.model === "string" ? selection.model : route && typeof route.model === "string" ? route.model : undefined;
  if (!provider || !model) return null;
  return { provider, model };
}

/**
 * 调用 agent.model.select 的多重签名兼容：
 * v1（当前 DSH）→ { provider, model, reasoningEffort }；若签名变了则依次退化为
 * { reasoningEffort }、纯字符串。返回命中的签名名，便于日志。
 */
function selectWithCompat(agent, selection, effort) {
  const route = routeFieldsOf(selection) || { provider: undefined, model: undefined };
  const attempts = [
    { name: "full", args: [{ provider: route.provider, model: route.model, reasoningEffort: effort }] },
    { name: "effort-only", args: [{ reasoningEffort: effort }] },
    { name: "string", args: [effort] },
  ];
  let lastError;
  for (const attempt of attempts) {
    try {
      agent.model.select(...attempt.args);
      return { ok: true, attempt: attempt.name };
    } catch (error) {
      lastError = error;
    }
  }
  return { ok: false, error: lastError };
}

/** 纯函数：任务书 + 能力 → 目标档/实际档（handler 与 fallback 共用，保证口径一致）。 */
function planEffort(cfg, cap, text, fromEffort, seededSession) {
  const scored = scoreTask(text);
  const from = typeof fromEffort === "string" ? fromEffort : null;
  const targetRank = text ? targetRankOf(scored.score, cfg) : (rankOf(cfg.fallbackEffort) ?? EFFORT_RANK.medium);
  const outputCap = text ? capRankOf(text) : null;
  const typeCap = text ? taskTypeCap(text, cfg) : null;
  // 多个 cap 同时命中时取最严格的那个（档位最低的）。
  const caps = [outputCap, typeCap].filter(Boolean).sort((a, b) => a.rank - b.rank);
  const primaryCap = caps.length > 0 ? caps[0] : null;
  const inheritedRank = seededSession ? rankOf(from) : undefined;
  let allowedRank = targetRank;
  if (primaryCap) allowedRank = Math.min(allowedRank, primaryCap.rank);
  // fork/续跑只降不升：允许的最高档不超过继承档。
  if (inheritedRank !== undefined) allowedRank = Math.min(allowedRank, inheritedRank);
  const capped = primaryCap ? primaryCap.rank < targetRank : false;
  const cappedByInherited = inheritedRank !== undefined && inheritedRank < targetRank;
  const effort = chooseEffort(cfg, cap.efforts, allowedRank, capped);
  return { scored, from, targetRank, typeCap, primaryCap, capped, cappedByInherited, effort };
}

/* ------------------------------------------------------------------ *
 * 事件处理
 * ------------------------------------------------------------------ */
function skip(cfg, entry) {
  decisionLine(cfg, { kind: "subagent", ...entry });
}

/**
 * 子代理拿到第一份任务书：打分 → 夹取 → 立即 select。
 * inbox 的 appended 事件在 append 完成之后才 emit，因此这里 select 合法。
 */
function handleInboxInserted(ctx, cfg, state, payload) {
  let agent;
  let base = { kind: "subagent" };
  try {
    agent = payload && payload.agent;
    if (!agent) return;
    const session = agent.session;
    if (!session || sessionOrigin(session) !== "subagent") return; // 主会话不碰
    bumpHealth(state, "inboxEvents");
    const sessionId = sessionIdOf(session);
    const message = payload.message;
    base = { kind: "subagent", session: sessionId, via: "inbox-inserted", depth: depthOf(session) };

    if (state.decided.has(sessionId)) {
      state.pendingText.delete(sessionId); // 已定档，缓存的任务书不再需要
      return;
    }
    const selection = currentSelection(agent);
    if (!selection) return skip(cfg, { ...base, skip: "no-model" });
    const route = routeOf(selection);
    const from = effortFromSelection(selection);
    const seededSession = isSeededSession(session) || hasPriorHistory(session);

    // 任务书文本：本条消息优先；若之前因能力未就绪跳过，用缓存的第一条任务书兜底
    // （首条才通常是真正的任务书，冷路由预热后的第二条短消息不能拿来定档）。
    let text = textOf(message && message.content).trim();
    const pending = state.pendingText.get(sessionId);
    if (typeof pending === "string" && pending.length > text.length) text = pending;
    if (text && (pending === undefined || text.length > pending.length)) {
      state.pendingText.set(sessionId, text);
      pruneMap(state.pendingText, MAX_DECIDED_ENTRIES);
    }
    const scored = scoreTask(text);

    if (seededSession && cfg.continuationKeep && text && CONTINUATION_RE.test(text)) {
      // 续接消息（v0.2.5）：保持继承档，避免 DSH 重启后把续接任务从 high 误降到 low。
      state.decided.set(sessionId, { keep: true, route, at: Date.now() });
      state.pendingText.delete(sessionId);
      pruneMap(state.decided, MAX_DECIDED_ENTRIES);
      bumpHealth(state, "kept");
      persistState(cfg, state);
      return skip(cfg, { ...base, skip: "continuation-keep", route, from, chars: scored.chars, head: headOfText(cfg, text) });
    }

    if (seededSession && (!cfg.seededScoring || !text || scored.greeting || scored.chars < cfg.seededMinChars)) {
      // fork / 续跑：任务书太短（继续/谢谢）或关闭了 seededScoring → 保持继承档，不猜。
      state.decided.set(sessionId, { keep: true, route, at: Date.now() });
      state.pendingText.delete(sessionId);
      pruneMap(state.decided, MAX_DECIDED_ENTRIES);
      bumpHealth(state, "kept");
      persistState(cfg, state);
      return skip(cfg, { ...base, skip: "seeded-keep", route, from, chars: scored.chars, head: headOfText(cfg, text) });
    }

    const cap = state.capabilities.get(route);
    if (!cap || cap.state !== "ready") {
      const reason = capabilitySkipReason(cap);
      if (reason === "no-reasoning" || reason === "capability-failed") {
        return skip(cfg, { ...base, skip: reason, route, from, error: cap && cap.error });
      }
      // 还没预热好：先主动补一次预热（fire-and-forget，dedup 靠 inFlight），
      // 再等下一轮/下一条消息。否则热重载/重启后没有 agent/created 的老会一直 warming（v0.2.7）。
      warmCapability(cfg, state, svc(ctx, "llm"), route, selection, "inbox-warming");
      bumpHealth(state, "warming");
      return skip(cfg, { ...base, skip: "warming", route, from, chars: scored.chars, head: headOfText(cfg, text) });
    }

    const plan = planEffort(cfg, cap, text, from, seededSession);
    const targetRank = plan.targetRank;
    const typeCap = plan.typeCap;
    const primaryCap = plan.primaryCap;
    const capped = plan.capped;
    const cappedByInherited = plan.cappedByInherited;
    const effort = plan.effort;
    if (!effort) {
      return skip(cfg, { ...base, skip: "no-usable-effort", route, from, score: scored.score, tags: scored.tags, chars: scored.chars });
    }

    const unchanged = from !== null && from.toLowerCase() === effort.toLowerCase();
    if (!unchanged) {
      const picked = selectWithCompat(agent, selection, effort);
      if (!picked.ok) {
        bootLine(cfg, { kind: "handler-error", where: "agent.model.select", session: sessionId, route, error: errText(picked.error) });
        bumpHealth(state, "selectFailed");
        return skip(cfg, { ...base, skip: "select-failed", route, from, to: effort, error: errText(picked.error) });
      }
      if (picked.attempt !== "full") {
        bootLine(cfg, { kind: "select-compat", session: sessionId, route, attempt: picked.attempt });
      }
    }

    const record = {
      score: text ? scored.score : 0,
      tags: text ? scored.tags : ["fallback"],
      signals: text ? scored.signals : [],
      lengthBonus: text ? scored.lengthBonus : 0,
      chars: text ? scored.chars : 0,
      head: headOfText(cfg, text),
      effort,
      route,
      fallback: !text,
      at: Date.now(),
    };
    state.decided.set(sessionId, record);
    state.pendingText.delete(sessionId);
    pruneMap(state.decided, MAX_DECIDED_ENTRIES);
    decisionLine(cfg, {
      ...base,
      from,
      to: effort,
      target: text ? idForRank(targetRank) : "fallback",
      cap: capped ? primaryCap.tag : cappedByInherited ? "inherited" : undefined,
      typeCap: typeCap ? typeCap.tag : undefined,
      seeded: seededSession || undefined,
      unchanged,
      first: true,
      fallback: record.fallback || undefined,
      score: record.score,
      tags: record.tags,
      signals: record.signals,
      lengthBonus: record.lengthBonus || undefined,
      chars: record.chars,
      route,
      head: record.head,
    });
    bumpHealth(state, "decisions", record.at);
    persistState(cfg, state);
  } catch (error) {
    const sessionId = agent && agent.session ? sessionIdOf(agent.session) : "<unknown>";
    decisionLine(cfg, { ...base, skip: "handler-error", error: errText(error) });
    bootLine(cfg, { kind: "handler-error", where: "agent/inbox/inserted", session: sessionId, error: errText(error) });
    bumpHealth(state, "handlerErrors");
  }
}

async function handleAgentCreated(ctx, cfg, state, payload) {
  try {
    const agent = payload && payload.agent;
    if (!agent) return;
    const session = agent.session;
    if (!session || sessionOrigin(session) !== "subagent") return; // 主会话不碰
    bumpHealth(state, "agentsCreated");
    const selection = currentSelection(agent);
    if (!selection) return;
    const route = routeOf(selection);
    const cap = state.capabilities.get(route);
    const freshEnough = cap && (cap.state === "ready" || Date.now() - (cap.at || 0) <= CAPABILITY_RETRY_MS);
    if (freshEnough) return;
    // agent/created 是 serial 事件（框架 await 监听器）：把能力查询做完再放行创建，
    // 子代理首轮 inbox 插入时通常已有缓存。超时只降级成 skip:"warming"，绝不卡创建。
    const startedAt = Date.now();
    const settled = await withTimeout(warmCapability(cfg, state, svc(ctx, "llm"), route, selection, "agent-created"), PREWARM_TIMEOUT_MS);
    bootLine(cfg, { kind: "capability-prewarm", route, session: agent.id, settled, timedOut: !settled, ms: Date.now() - startedAt });
  } catch (error) {
    bootLine(cfg, { kind: "handler-error", where: "agent/created", error: errText(error) });
    bumpHealth(state, "handlerErrors");
  }
}

/**
 * 诊断：子代理首轮 turn/start 时核对档位是否真的生效。
 * 这里绝不 select（append 发布中会重入报错），只读不写，用于排障。
 */
function handleTurnStartVerify(ctx, cfg, state, session, event) {
  try {
    if (!session || sessionOrigin(session) !== "subagent") return;
    const sessionId = sessionIdOf(session);
    // 真实 SessionEvent 形如 { type: "turn/start", data: { turn } }，兼容事件对象直接带 turn 的情况。
    const turn = typeof event?.data?.turn === "number"
      ? event.data.turn
      : (typeof event?.turn === "number" ? event.turn : null);
    const base = { kind: "subagent", session: sessionId, turn, via: "verify", depth: depthOf(session) };
    if (state.verified.has(sessionId)) return;
    state.verified.add(sessionId);
    pruneSet(state.verified, MAX_DECIDED_ENTRIES);

    const record = state.decided.get(sessionId);
    if (!record) {
      bumpHealth(state, "missedInbox");
      // 首轮开始前没有收到 agent/inbox/inserted：v1.2.0 起先尝试兼容回退
      // （从会话消息里取任务书，延迟到 append 发布结束后再 select）。
      if (cfg.compatFallback !== false) {
        scheduleFallbackDecision(ctx, cfg, state, session, sessionId);
        return skip(cfg, { ...base, skip: "missed-inbox", fallback: true });
      }
      return skip(cfg, { ...base, skip: "missed-inbox" });
    }
    if (typeof record.effort !== "string") return; // keep=true（fork/续跑）不核对
    const selection = currentSelection(findAgent(svc(ctx, "agents"), sessionId));
    const actual = effortFromSelection(selection);
    const applied = typeof actual === "string" && actual.toLowerCase() === record.effort.toLowerCase();
    decisionLine(cfg, {
      ...base,
      expected: record.effort,
      actual,
      applied,
      route: record.route,
    });
    bumpHealth(state, applied ? "verifyOk" : "verifyFailed");
  } catch (error) {
    bootLine(cfg, { kind: "handler-error", where: "session/event(verify)", error: errText(error) });
    bumpHealth(state, "handlerErrors");
  }
}

function pruneSet(set, max) {
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

/* ------------------------------------------------------------------ *
 * inbox 钩子缺失时的兼容回退（v1.2.0）
 * DSH 大版本若改名/改时序，agent/inbox/inserted 可能不再送达；
 * 这里从会话消息里取首条用户任务书，延迟到 turn/start 发布结束后重新 select。
 * ------------------------------------------------------------------ */
function sessionMessagesOf(session) {
  try {
    const candidates = [session.events, session.messages, session.transcript, session.history];
    for (const list of candidates) {
      if (Array.isArray(list)) return list;
      if (list && Array.isArray(list.items)) return list.items;
    }
  } catch {
    /* 字段缺失就当没有 */
  }
  return [];
}

/** 取会话里最后一条用户消息文本（用作 fallback 的任务书）。 */
function readSessionTaskText(session) {
  const list = sessionMessagesOf(session);
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const entry = list[index];
    if (!entry || typeof entry !== "object") continue;
    const role = entry.role ?? entry.author;
    const type = String(entry.type ?? "");
    const isUser = role === "user" || (/user/i.test(type) && /message/i.test(type));
    if (!isUser) continue;
    const content = entry.content ?? (entry.message && entry.message.content) ?? entry.text;
    const text = textOf(content).trim();
    if (text) return text;
  }
  return "";
}

function scheduleFallbackDecision(ctx, cfg, state, session, sessionId) {
  if (!session || !sessionId || state.fallbackScheduled.has(sessionId)) return;
  state.fallbackScheduled.add(sessionId);
  const timer = setTimeout(() => {
    state.fallbackScheduled.delete(sessionId);
    applyFallbackDecision(ctx, cfg, state, session, sessionId).catch(() => {});
  }, 0);
  if (timer && typeof timer.unref === "function") timer.unref();
}

async function applyFallbackDecision(ctx, cfg, state, session, sessionId) {
  const report = (ok, extra) => bootLine(cfg, { kind: "fallback-result", session: sessionId, ok, ...(extra || {}) });
  try {
    const agent = findAgent(svc(ctx, "agents"), sessionId);
    if (!agent) return report(false, { reason: "no-agent" });
    const selection = currentSelection(agent);
    if (!selection) return report(false, { reason: "no-model" });
    const route = routeOf(selection);
    const text = readSessionTaskText(session);
    if (!text) return report(false, { reason: "no-task-text", route });
    const seededSession = isSeededSession(session) || hasPriorHistory(session);
    let cap = state.capabilities.get(route);
    if (!cap || cap.state !== "ready") {
      await warmCapability(cfg, state, svc(ctx, "llm"), route, selection, "fallback-warm");
      cap = state.capabilities.get(route);
    }
    if (!cap || cap.state !== "ready") return report(false, { reason: "capability-not-ready", route });
    const plan = planEffort(cfg, cap, text, effortFromSelection(selection), seededSession);
    if (!plan.effort) return report(false, { reason: "no-usable-effort", route });
    const unchanged = plan.from !== null && plan.from.toLowerCase() === plan.effort.toLowerCase();
    if (!unchanged) {
      const picked = selectWithCompat(agent, selection, plan.effort);
      if (!picked.ok) {
        bumpHealth(state, "selectFailed");
        return report(false, { reason: "select-failed", route, error: errText(picked.error) });
      }
      if (picked.attempt !== "full") bootLine(cfg, { kind: "select-compat", session: sessionId, route, attempt: picked.attempt });
    }
    const base = { kind: "subagent", session: sessionId, via: "fallback", depth: depthOf(session) };
    const decision = plan.scored;
    state.decided.set(sessionId, {
      score: decision.score,
      tags: decision.tags,
      chars: decision.chars,
      head: headOfText(cfg, text),
      effort: plan.effort,
      route,
      fallback: true,
      at: Date.now(),
    });
    state.pendingText.delete(sessionId);
    state.verified.delete(sessionId); // 下一轮 turn/start 允许重新核对
    pruneMap(state.decided, MAX_DECIDED_ENTRIES);
    bumpHealth(state, "decisions", Date.now());
    persistState(cfg, state);
    decisionLine(cfg, {
      ...base,
      from: plan.from,
      to: plan.effort,
      target: idForRank(plan.targetRank),
      cap: plan.capped ? plan.primaryCap.tag : plan.cappedByInherited ? "inherited" : undefined,
      typeCap: plan.typeCap ? plan.typeCap.tag : undefined,
      seeded: seededSession || undefined,
      unchanged,
      first: true,
      fallback: true,
      score: decision.score,
      tags: decision.tags,
      signals: decision.signals,
      lengthBonus: decision.lengthBonus || undefined,
      chars: decision.chars,
      route,
      head: headOfText(cfg, text),
    });
    report(true, { to: plan.effort, route, chars: decision.chars });
  } catch (error) {
    report(false, { reason: "exception", error: errText(error) });
  }
}

function createState() {  return {
    decided: new Map(),
    pendingText: new Map(), // 冷路由时暂存的首条任务书，能力就绪后用于定档
    capabilities: new Map(),
    inFlight: new Set(),
    verified: new Set(),
    fallbackScheduled: new Set(), // inbox 钩子缺失时的延迟回退去重
    latestVersion: null,
    // v0.5.0：健康巡检计数器（进程内，重载后重新开始）
    health: {
      decisions: 0,
      verifyOk: 0,
      verifyFailed: 0,
      warming: 0,
      selectFailed: 0,
      handlerErrors: 0,
      kept: 0,
      agentsCreated: 0,
      inboxEvents: 0,
      missedInbox: 0,
      lastDecisionAt: null,
      snapshot: null,
    },
  };
}

const HEALTH_KEYS = [
  "decisions",
  "verifyOk",
  "verifyFailed",
  "warming",
  "selectFailed",
  "handlerErrors",
  "kept",
  "agentsCreated",
  "inboxEvents",
  "missedInbox",
];

/** 健康计数（v0.5.0）：只做累加，异常由 healthProbe 统一判定。 */
function bumpHealth(state, key, at) {
  try {
    if (!state || !state.health) return;
    state.health[key] = (state.health[key] || 0) + 1;
    if (key === "decisions" && at) state.health.lastDecisionAt = at;
  } catch {
    /* 计数失败不影响主流程 */
  }
}

/**
 * 静默健康巡检（v0.5.0）：selfcheck + 统计窗口内异常，只写 boot.log，不进会话。
 * 正常记 health 行；selfcheck 失败 / handler-error / verify 未应用 / select-failed /
 * warming 过多时记 alert 行（status.mjs 会展示告警）。
 */
function runHealthProbe(cfg, state, source) {
  try {
    const health = state.health;
    const prev = health.snapshot || {};
    const delta = {};
    for (const key of HEALTH_KEYS) delta[key] = (health[key] || 0) - (prev[key] || 0);
    const check = runSelfCheck(cfg);
    const alerts = [];
    if (!check.pass) alerts.push(`selfcheck:${check.failed.join(",")}`);
    if (delta.handlerErrors > 0) alerts.push(`handler-error+${delta.handlerErrors}`);
    if (delta.verifyFailed > 0) alerts.push(`verify-未应用+${delta.verifyFailed}`);
    if (delta.selectFailed > 0) alerts.push(`select-failed+${delta.selectFailed}`);
    if (delta.warming > 3) alerts.push(`warming+${delta.warming}`);
    // v1.2.0：有子代理创建、却没有 inbox 钩子事件 → 大概率是 DSH 改了事件名/时序。
    if (delta.agentsCreated > 0 && delta.inboxEvents === 0) alerts.push(`inbox-hook-missing(agents:${delta.agentsCreated})`);
    if (delta.missedInbox > 0) alerts.push(`missed-inbox+${delta.missedInbox}`);
    bootLine(cfg, {
      kind: alerts.length > 0 ? "alert" : "health",
      source,
      pass: alerts.length === 0,
      selfcheck: check.pass,
      delta,
      totals: Object.fromEntries(HEALTH_KEYS.map((key) => [key, health[key] || 0])),
      lastDecisionAt: health.lastDecisionAt || undefined,
      alerts: alerts.length > 0 ? alerts : undefined,
    });
    health.snapshot = Object.fromEntries(HEALTH_KEYS.map((key) => [key, health[key] || 0]));
  } catch (error) {
    bootLine(cfg, { kind: "health-error", source, error: errText(error) });
  }
}

function detectDshVersion() {
  try {
    if (typeof process !== "undefined" && typeof process.resourcesPath === "string") {
      const pkgPath = path.join(process.resourcesPath, "app.asar", "dsh", "package.json");
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8").replace(/^\uFEFF/, ""));
      if (pkg && typeof pkg.version === "string") return pkg.version;
    }
  } catch {
    /* 非 Electron 环境或 asar 不可读 */
  }
  try {
    return process.env.DSH_VERSION || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 在线更新检查（v1.2.0）：异步、不阻塞 apply，失败只写 boot.log。
 * 正常时：newer → `update-available`；已是新版 → `update-ok`；网络/解析失败 → `update-check-failed`。
 */
async function checkForUpdate(cfg, state) {
  if (cfg.updateCheck === false) return;
  let timer;
  try {
    const controller = typeof AbortController === "function" ? new AbortController() : undefined;
    if (controller) {
      timer = setTimeout(() => controller.abort(), UPDATE_TIMEOUT_MS);
      if (timer && typeof timer.unref === "function") timer.unref();
    }
    const response = await fetch(cfg.updateUrl, {
      signal: controller && controller.signal,
      headers: { accept: "application/json" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const latest = data && (typeof data.version === "string" ? data.version : data.dist && typeof data.dist.version === "string" ? data.dist.version : null);
    if (!latest) throw new Error("响应里没有 version 字段");
    state.latestVersion = latest;
    const comparison = compareVersions(latest, VERSION);
    bootLine(cfg, { kind: comparison > 0 ? "update-available" : "update-ok", current: VERSION, latest, url: cfg.updateUrl });
  } catch (error) {
    bootLine(cfg, { kind: "update-check-failed", current: VERSION, error: errText(error), url: cfg.updateUrl });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function apply(ctx, rawConfig) {
  const env = readEnvOverrides();
  const cfg = normalizeConfig(rawConfig, env.values);
  cfg.warnings.push(...env.warnings);
  try {
    bootLine(cfg, {
      kind: "apply-enter",
      version: VERSION,
      dir: PLUGIN_DIR,
      node: typeof process !== "undefined" && process.versions ? process.versions.node : undefined,
      dshVersion: detectDshVersion(),
      config: cfg,
      env: Object.keys(env.names).length > 0 ? env.names : undefined,
    });
    for (const warning of cfg.warnings) writeJsonl("boot.log", { t: nowIso(), kind: "config-warning", note: warning }, cfg);
    // v0.4.0：加载自检——插件自己确认打分/cap/阈值/否定/续接逻辑没被改坏。
    const selfCheck = runSelfCheck(cfg);
    bootLine(cfg, { kind: "selfcheck", pass: selfCheck.pass, checks: selfCheck.checks, failed: selfCheck.failed.length > 0 ? selfCheck.failed : undefined });
    if (!selfCheck.pass) {
      writeJsonl("boot.log", { t: nowIso(), kind: "config-warning", note: `selfcheck 未通过：${selfCheck.failed.join(", ")}` }, cfg);
    }
    if (!cfg.enabled) {
      bootLine(cfg, { kind: "apply-done", enabled: false });
      return;
    }
    if (!cfg.onlySubagents) {
      // 硬边界：不管配置怎么写，主会话永远不动。
      bootLine(cfg, { kind: "config-warning", note: "onlySubagents=false 被忽略：本插件永不动主会话" });
    }
    const state = createState();
    // v1.3.0：先把老包名时期的状态文件迁移过来，再恢复 decided/能力缓存。
    migrateLegacyStateFile();
    // v1.1.0：恢复上次的 decided / 能力缓存，热重载或重启后不重新定档、不冷启动 warming。
    const loaded = loadPersistedState(cfg, state);
    bootLine(cfg, { kind: "state-loaded", decided: state.decided.size, capabilities: state.capabilities.size, dropped: loaded.dropped > 0 ? loaded.dropped : undefined });
    // 注册监听做容错：DSH 升级导致事件缺失/改名时不让整个 apply 失败，留下 hook-warning。
    const hooks = [];
    const register = (event, handler) => {
      try {
        ctx.on(event, handler, { global: true });
        hooks.push(event);
      } catch (error) {
        bootLine(cfg, { kind: "hook-warning", event, error: errText(error) });
      }
    };
    register("agent/created", (payload) => handleAgentCreated(ctx, cfg, state, payload));
    register("agent/inbox/inserted", (payload) => handleInboxInserted(ctx, cfg, state, payload));
    // 只读核对（绝不 select）：首轮 turn/start 时校验档位是否已生效，方便排障。
    register("session/event", (session, event) => {
      if (event && event.type === "turn/start") handleTurnStartVerify(ctx, cfg, state, session, event);
    });
    // v0.5.0：静默健康巡检（C 模式）——只写 boot.log，绝不给会话发消息。
    runHealthProbe(cfg, state, "apply");
    if (cfg.healthCheck) {
      try {
        const everyMs = cfg.healthEveryMinutes * 60_000;
        const startLoop = () => {
          const handle = globalThis.setInterval(() => runHealthProbe(cfg, state, "timer"), everyMs);
          if (handle && typeof handle.unref === "function") handle.unref(); // 不阻塞进程退出
          return handle;
        };
        if (typeof ctx.effect === "function") {
          // Cordis effect：插件卸载/热重载时自动 clearInterval，不会留下野定时器。
          ctx.effect(() => {
            const handle = startLoop();
            return () => globalThis.clearInterval(handle);
          });
        } else {
          const handle = startLoop();
          if (typeof ctx.on === "function") ctx.on("dispose", () => globalThis.clearInterval(handle));
        }
        bootLine(cfg, { kind: "health-loop", everyMinutes: cfg.healthEveryMinutes });
      } catch (error) {
        bootLine(cfg, { kind: "health-loop-failed", error: errText(error) });
      }
    }
    bootLine(cfg, { kind: "apply-done", enabled: true, onlySubagents: true, listeners: hooks });
    // 在线更新检查：不 await，绝不阻塞插件加载
    checkForUpdate(cfg, state).catch(() => {});
  } catch (error) {
    bootLine(cfg, { kind: "apply-error", error: errText(error) });
  }
}

export default { name, apply };
