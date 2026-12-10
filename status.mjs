#!/usr/bin/env node
/**
 * AutoEffort（包名 auto-effort）/ status.mjs
 *
 * 只读运维自检：不用打开 DSH、不用看原始 JSONL，一眼看清
 *   - 文件版本 vs 当前进程实际加载的版本（改完插件没重启会在这里暴露）
 *   - 最近一次生效的配置（含 warning）
 *   - profile 里插件能不能被解析、junction 是否指对
 *   - 最近 N 条子代理定档/跳过决策，以及跳过原因统计
 *
 * 用法：
 *   node status.mjs                 # 人类可读
 *   node status.mjs --json          # 机器可读（便于脚本/看板）
 *   node status.mjs --lines 20      # 最近 20 条决策（默认 10）
 *   node status.mjs --profile other # 指定 profile（默认 desktop）
 *
 * 纯 Node、无第三方依赖、不修改任何文件。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
/** rank → 档位名（与 index.js 的 EFFORT_RANK 一致）。 */
const RANK_NAMES = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const rankName = (rank) => RANK_NAMES[Math.max(0, Math.min(RANK_NAMES.length - 1, Math.round(Number(rank) || 0)))];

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
const LOG_DIR = resolveLogDir(process.env.DSH_SUBAGENT_EFFORT_LOG_DIR);

function parseArgs(argv) {
  const args = { json: false, lines: 10, profile: "desktop", help: false, version: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") args.json = true;
    else if (arg === "--version" || arg === "-v") args.version = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--lines") args.lines = Math.max(0, Number(argv[++i]) || 0);
    else if (arg === "--profile") args.profile = String(argv[++i] || "desktop");
    else {
      console.error(`未知参数: ${arg}（--help 查看用法）`);
      process.exit(2);
    }
  }
  return args;
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function readJsonl(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      entries.push(JSON.parse(text));
    } catch {
      /* 半行/轮转残片直接跳过 */
    }
  }
  return entries;
}

function fmtTime(iso) {
  if (typeof iso !== "string") return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function shortId(value) {
  return typeof value === "string" && value.length > 8 ? value.slice(0, 8) : String(value ?? "-");
}

function truncate(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function inspectLink(linkPath, expectedReal) {
  let stat;
  try {
    stat = fs.lstatSync(linkPath);
  } catch {
    return { state: "missing" };
  }
  if (!stat.isSymbolicLink()) return { state: "real" };
  let real;
  try {
    real = fs.realpathSync(linkPath);
  } catch {
    return { state: "broken" };
  }
  const expected = fs.realpathSync(expectedReal);
  return { state: real.toLowerCase() === expected.toLowerCase() ? "ok" : "wrong-target", real };
}

function collect(args) {
  const pkg = readJson(path.join(PLUGIN_DIR, "package.json")) || {};
  const boot = [...readJsonl(path.join(LOG_DIR, "boot.log.1")), ...readJsonl(path.join(LOG_DIR, "boot.log"))];
  const decisions = [...readJsonl(path.join(LOG_DIR, "decisions.log.1")), ...readJsonl(path.join(LOG_DIR, "decisions.log"))];

  const lastOf = (kind) => [...boot].reverse().find((entry) => entry.kind === kind) || null;
  const moduleEval = lastOf("module-eval");
  const applyEnter = lastOf("apply-enter");
  const applyDone = lastOf("apply-done");
  const lastCapability = lastOf("capability");
  const selfCheck = lastOf("selfcheck");
  const healthProbe = [...boot].reverse().find((entry) => entry.kind === "health" || entry.kind === "alert") || null;
  const stateLoaded = lastOf("state-loaded");
  const updateLine = lastOf("update-available") || lastOf("update-ok") || lastOf("update-check-failed");

  const configWarnings = applyEnter && Array.isArray(applyEnter.config?.warnings) ? applyEnter.config.warnings : [];
  const config = applyEnter && applyEnter.config ? applyEnter.config : null;

  const subagentDecisions = decisions.filter((entry) => entry.kind === "subagent");
  const recent = [...subagentDecisions].reverse().slice(0, args.lines);

  const skipStats = {};
  for (const entry of subagentDecisions.slice(-300)) {
    if (entry.skip) skipStats[entry.skip] = (skipStats[entry.skip] || 0) + 1;
  }

  const profileDir = path.join(os.homedir(), ".dsh", "profiles", args.profile);
  const profilePkgPath = path.join(profileDir, "package.json");
  const profilePkg = readJson(profilePkgPath);
  const install = {
    profile: args.profile,
    profileDir,
    profileFound: Boolean(profilePkg),
    bundled: Boolean(profilePkg?.dsh?.profile?.bundles?.includes(pkg.name)),
    dependency: profilePkg?.dependencies?.[pkg.name] ?? null,
    pluginLink: inspectLink(path.join(profileDir, "plugins", path.basename(PLUGIN_DIR)), PLUGIN_DIR),
    nodeModulesLink: inspectLink(path.join(profileDir, "node_modules", pkg.name), PLUGIN_DIR),
    resolved: null,
  };
  if (profilePkg) {
    try {
      install.resolved = createRequire(profilePkgPath).resolve(pkg.name);
    } catch (error) {
      install.resolved = `解析失败：${error.message}`;
    }
  }

  const loadedVersion = moduleEval?.version ?? applyEnter?.version ?? null;
  const stale = loadedVersion !== null && pkg.version !== undefined && loadedVersion !== pkg.version;

  return {
    version: pkg.version ?? "unknown",
    name: pkg.name ?? "auto-effort",
    pluginDir: PLUGIN_DIR,
    logDir: LOG_DIR,
    loaded: {
      version: loadedVersion,
      pid: moduleEval?.pid ?? null,
      at: moduleEval?.t ?? applyEnter?.t ?? null,
      applied: applyDone?.enabled === true,
      listeners: applyDone?.listeners ?? null,
    },
    stale,
    selfCheck,
    healthProbe,
    stateLoaded,
    update: updateLine,
    config,
    configWarnings,
    env: applyEnter?.env ?? null,
    profile: install,
    recent,
    skipStats,
    decisionCount: subagentDecisions.length,
  };
}

function renderHuman(report) {
  const lines = [];
  lines.push(`${report.name}  v${report.version}`);
  lines.push(`插件目录: ${report.pluginDir}`);
  lines.push(`日志目录: ${report.logDir}`);
  lines.push("");

  lines.push("【加载状态】");
  if (report.loaded.version === null) {
    lines.push("  ⚠ 从未加载：boot.log 里没有加载记录，检查 profile 是否包含本插件。");
  } else {
    lines.push(`  最近加载: ${fmtTime(report.loaded.at)}  version=${report.loaded.version}  pid=${report.loaded.pid ?? "-"}`);
    lines.push(`  apply-done: ${report.loaded.applied ? "正常" : "缺失/未完成"}  监听: ${(report.loaded.listeners || []).join(", ") || "-"}`);
    if (report.stale) {
      lines.push(`  ⚠ 文件版本 ${report.version} ≠ 已加载 ${report.loaded.version}：改完插件后重启 DSH 才会生效。`);
    } else {
      lines.push("  ✔ 文件版本与已加载版本一致");
    }
    if (report.selfCheck) {
      const check = report.selfCheck;
      lines.push(
        `  加载自检: ${check.pass ? "✔ 通过" : "⚠ 失败"}（${check.checks ?? "?"} 项${check.failed && check.failed.length ? `，失败：${check.failed.join(", ")}` : ""}）`,
      );
    } else {
      lines.push("  加载自检: （当前版本没有 selfcheck 记录，重启后生效）");
    }
    if (report.healthProbe) {
      const probe = report.healthProbe;
      const detail = probe.alerts ? `，告警：${probe.alerts.join(" / ")}` : "";
      lines.push(`  健康巡检: ${probe.pass ? "✔ 正常" : "⚠ 有告警"}（${fmtTime(probe.t)}，source=${probe.source}${detail}）`);
    }
    if (report.stateLoaded) {
      lines.push(`  状态恢复: decided=${report.stateLoaded.decided ?? 0} 条，能力缓存=${report.stateLoaded.capabilities ?? 0} 个路由`);
    }
    if (report.update) {
      const kind = report.update.kind;
      const text =
        kind === "update-available"
          ? `⬆ 发现新版本 ${report.update.latest}（当前 ${report.update.current}），运行 node update.mjs --check 查看更新方式`
          : kind === "update-ok"
            ? `✔ 已是最新（${report.update.current}）`
            : `⚠ 检查失败（离线或包还没发布，可忽略）：${report.update.error ?? ""}`;
      lines.push(`  在线更新: ${text}`);
    }
  }
  lines.push("");

  lines.push("【生效配置】");
  if (!report.config) {
    lines.push("  （无 apply-enter 记录）");
  } else {
    const c = report.config;
    lines.push(`  enabled=${c.enabled} onlySubagents=${c.onlySubagents} min=${c.minEffort} max=${c.maxEffort} fallback=${c.fallbackEffort}`);
    lines.push(`  seededScoring=${c.seededScoring} seededMinChars=${c.seededMinChars} continuationKeep=${c.continuationKeep ?? "(默认开启)"} log=${c.log} logMaxBytes=${c.logMaxBytes ?? "(默认 4MB，需重启后生效)"} logHeadChars=${c.logHeadChars ?? "(默认 160)"}`);
    lines.push(
      `  任务类型预设 taskTypeCaps=${
        c.taskTypeCaps === undefined ? "(当前加载版本没有该项，需重启)" : c.taskTypeCaps !== false ? "开启（调研/评审封顶 high）" : "关闭"
      }`,
    );
    const thresholds = Array.isArray(c.thresholds) && c.thresholds.length > 0
      ? c.thresholds.map((row) => `${rankName(row.rank)}≥${row.min}`).join(" / ")
      : undefined;
    lines.push(`  分数阈值 thresholds=${thresholds ?? "(默认 0→minimal / 1→medium / 3→high / 6→max)"}`);
    if (report.env && Object.keys(report.env).length > 0) {
      const envText = Object.entries(report.env)
        .map(([key, value]) => `${key.replace("DSH_SUBAGENT_EFFORT_", "")}=${value}`)
        .join(" ");
      lines.push(`  环境变量覆盖: ${envText}`);
    }
    lines.push(`  warnings: ${report.configWarnings.length ? report.configWarnings.join(" | ") : "无"}`);
  }
  lines.push("");

  lines.push(`【安装状态 / profile=${report.profile.profile}】`);
  const p = report.profile;
  lines.push(`  profile: ${p.profileFound ? "存在" : "⚠ 不存在（--profile 指定）"}`);
  lines.push(`  bundles 含本插件: ${p.bundled ? "是" : "否"}`);
  lines.push(`  dependencies: ${p.dependency ?? "（无）"}`);
  lines.push(`  plugins 链接: ${linkText(p.pluginLink)}`);
  lines.push(`  node_modules 链接: ${linkText(p.nodeModulesLink)}`);
  lines.push(`  解析结果: ${p.resolved ?? "-"}`);
  lines.push("");

  lines.push(`【最近决策】共 ${report.decisionCount} 条子代理记录，显示最近 ${report.recent.length} 条`);
  if (report.recent.length === 0) {
    lines.push("  （还没有子代理决策；派一个子代理后再看）");
  } else {
    lines.push("  时间        会话      方向          档位变化      目标        cap        类型cap    评分  标签            字数");
    for (const entry of report.recent) {
      const time = fmtTime(entry.t).slice(11);
      if (entry.via === "verify") {
        lines.push(`  ${time}  ${shortId(entry.session)}  verify        期望${entry.expected}→实际${entry.actual}  applied=${entry.applied}`);
        continue;
      }
      if (entry.skip) {
        lines.push(`  ${time}  ${shortId(entry.session)}  ${entry.via || "skip"}  skip=${entry.skip}  ${truncate(entry.head, 60)}`);
        continue;
      }
      const tags = (entry.tags || []).join(",") || "-";
      lines.push(
        `  ${time}  ${shortId(entry.session)}  ${entry.via || "-"}  ${entry.from || "-"}→${entry.to || "-"}  ${entry.target || "-"}  ${entry.cap || "-"}  ${entry.typeCap || "-"}  ${entry.score ?? "-"}  ${tags}  ${entry.chars ?? "-"}`,
      );
    }
  }
  const skipEntries = Object.entries(report.skipStats || {});
  lines.push(`  跳过统计: ${skipEntries.length ? skipEntries.map(([k, v]) => `${k}×${v}`).join("  ") : "无"}`);
  return `${lines.join("\n")}\n`;
}

function linkText(link) {
  switch (link.state) {
    case "ok":
      return "✔ 正确";
    case "missing":
      return "⚠ 不存在（运行 node install.mjs）";
    case "real":
      return "⚠ 是真实目录而不是链接（运行 node install.mjs 可重建）";
    case "wrong-target":
      return `⚠ 指向 ${link.real}（运行 node install.mjs 修复）`;
    case "broken":
      return "⚠ 链接已失效（运行 node install.mjs 修复）";
    default:
      return "?";
  }
}

const args = parseArgs(process.argv.slice(2));
if (args.version) {
  const pkg = readJson(path.join(PLUGIN_DIR, "package.json")) || {};
  console.log(`${pkg.name ?? "auto-effort"} v${pkg.version ?? "?"}（status.mjs）`);
  process.exit(0);
}
if (args.help) {
  console.log("用法: node status.mjs [--json] [--lines N] [--profile desktop] [--version]");
  process.exit(0);
}

const report = collect(args);
if (args.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  process.stdout.write(renderHuman(report));
}
