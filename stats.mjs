#!/usr/bin/env node
/**
 * decisions.log 统计（v0.3.0）
 *
 * 把插件运行时写下的 decisions.log 汇总成一份可读报告：
 *   定档分布 / 目标档分布 / 升降档统计 / cap 命中 / 跳过原因 / 评分与标签 / verify 结果。
 * 纯只读，不依赖 DSH API，不加载插件本体。
 *
 * 用法:
 *   node stats.mjs                    # 读插件目录下 decisions.log
 *   node stats.mjs --lines 200        # 只看最近 200 条决策行
 *   node stats.mjs --suggest          # 额外输出自动调参建议（不用人工收样本）
 *   node stats.mjs --json             # 输出聚合结果（机器可读；配合 --suggest 含 suggestions）
 *   node stats.mjs --log-dir <目录>   # 换日志目录（自检/回归时用）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const RANK = Object.freeze({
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
});

function parseArgs(argv) {
  const args = { logDir: process.env.DSH_SUBAGENT_EFFORT_LOG_DIR || PLUGIN_DIR, lines: 0, json: false, suggest: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") args.json = true;
    else if (arg === "--suggest") args.suggest = true;
    else if (arg === "--lines") args.lines = Math.max(0, Number(argv[i + 1]) || 0);
    else if (arg === "--log-dir") args.logDir = argv[i + 1];
    else if (arg === "--version" || arg === "-v") {
      console.log(`auto-effort v${readPackageVersion()}（stats.mjs）`);
      process.exit(0);
    } else if (arg === "--help" || arg === "-h") {
      console.log("用法: node stats.mjs [--lines N] [--suggest] [--json] [--log-dir <目录>] [--version]");
      process.exit(0);
    } else {
      console.error(`未知参数: ${arg}（--help 查看用法）`);
      process.exit(2);
    }
    if (arg === "--lines" || arg === "--log-dir") i += 1;
  }
  return args;
}

function readPackageVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8").replace(/^\uFEFF/, "")).version ?? "?";
  } catch {
    return "?";
  }
}

function readEntries(file) {
  if (!fs.existsSync(file)) return [];
  const entries = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      /* 跳过坏行 */
    }
  }
  return entries;
}

const rankOf = (id) => (typeof id === "string" ? RANK[id.toLowerCase()] : undefined);
const inc = (map, key) => {
  const k = key === undefined || key === null ? "(空)" : String(key);
  map.set(k, (map.get(k) || 0) + 1);
};
const ranked = (map) => [...map.entries()].sort((a, b) => b[1] - a[1]);
const pad = (text, w) => String(text).padEnd(w);
const padStartNum = (n, w = 4) => String(n).padStart(w);

function percentile(values, ratio) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))];
}

function buildStats(entries) {
  const decisions = entries.filter((entry) => entry.kind === "subagent");
  const inbox = decisions.filter((entry) => entry.via === "inbox-inserted");
  const verify = decisions.filter((entry) => entry.via === "verify");
  const skips = decisions.filter((entry) => typeof entry.skip === "string");

  const via = new Map();
  const to = new Map();
  const target = new Map();
  const cap = new Map();
  const typeCap = new Map();
  const skip = new Map();
  const tags = new Map();
  const score = new Map();
  const signalStats = new Map(); // tag → { count, weightSum }
  const flips = new Map();
  let down = 0;
  let up = 0;
  let same = 0;
  let seeded = 0;
  let unchanged = 0;
  let applied = 0;
  let appliedFailed = 0;
  let fromUnknown = 0;
  const chars = [];

  for (const entry of decisions) {
    inc(via, entry.via);
    if (entry.via === "inbox-inserted") {
      inc(to, entry.to);
      inc(target, entry.target);
      inc(cap, entry.cap);
      inc(typeCap, entry.typeCap);
      if (entry.seeded) seeded += 1;
      if (entry.unchanged) unchanged += 1;
      if (entry.from === null || entry.from === undefined) fromUnknown += 1;
      const fromRank = rankOf(entry.from);
      const toRank = rankOf(entry.to);
      if (fromRank !== undefined && toRank !== undefined) {
        if (toRank < fromRank) down += 1;
        else if (toRank > fromRank) up += 1;
        else same += 1;
        inc(flips, `${entry.from} → ${entry.to}`);
      }
      if (typeof entry.chars === "number") chars.push(entry.chars);
      if (typeof entry.score === "number") inc(score, `score ${entry.score}`);
      if (Array.isArray(entry.tags)) for (const tag of entry.tags) inc(tags, tag);
      if (Array.isArray(entry.signals)) {
        for (const signal of entry.signals) {
          const tag = signal && typeof signal.tag === "string" ? signal.tag : "(未知)";
          const weight = signal && Number.isFinite(signal.weight) ? signal.weight : 0;
          const row = signalStats.get(tag) || { count: 0, weightSum: 0 };
          row.count += 1;
          row.weightSum += weight;
          signalStats.set(tag, row);
        }
      }
    } else if (entry.via === "verify") {
      if (entry.applied === true) applied += 1;
      else appliedFailed += 1;
    }
    if (typeof entry.skip === "string") inc(skip, entry.skip);
  }

  const average = (values) => (values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10 : 0);

  return {
    logFile: null,
    totals: {
      entries: entries.length,
      decisions: decisions.length,
      inbox: inbox.length,
      skips: skips.length,
      verify: verify.length,
      seeded,
      applied,
      appliedFailed,
      fromUnknown,
    },
    flips: { down, up, same, pairs: ranked(flips).slice(0, 8) },
    byTo: ranked(to),
    byTarget: ranked(target),
    caps: ranked(cap),
    typeCaps: ranked(typeCap),
    skipReasons: ranked(skip),
    tags: ranked(tags).slice(0, 10),
    signals: [...signalStats.entries()].map(([tag, row]) => ({ tag, count: row.count, weightSum: row.weightSum })).sort((a, b) => b.weightSum - a.weightSum),
    scores: ranked(score),
    chars: {
      avg: average(chars),
      p90: percentile(chars, 0.9),
      max: chars.length ? Math.max(...chars) : 0,
      min: chars.length ? Math.min(...chars) : 0,
    },
    unchanged,
    byVia: ranked(via),
  };
}

function printReport(stats) {  const { totals } = stats;
  console.log(`decisions.log: ${stats.logFile}`);
  console.log("");
  console.log("【总览】");
  console.log(`  决策行 ${totals.decisions} 条（inbox-inserted ${totals.inbox}，verify ${totals.verify}，skip ${totals.skips}）`);
  console.log(`  seeded 会话 ${totals.seeded} 条；档位未变 ${stats.unchanged} 条`);
  console.log(`  verify：applied=true ${totals.applied} 条，未应用 ${totals.appliedFailed} 条`);
  console.log("");

  const table = (title, rows, empty = "（无）") => {
    console.log(`【${title}】`);
    if (rows.length === 0) {
      console.log(`  ${empty}`);
    } else {
      for (const [key, count] of rows) console.log(`  ${pad(key, 22)} ${padStartNum(count)}`);
    }
    console.log("");
  };

  table("定档结果（to）", stats.byTo);
  table("目标档（target，cap 前）", stats.byTarget);
  table("输出 cap 命中", stats.caps);
  table("任务类型 cap 命中", stats.typeCaps);
  table("跳过原因", stats.skipReasons);
  table("评分分布", stats.scores);

  console.log("【升降档】");
  console.log(`  降档 ${stats.flips.down} 条，升档 ${stats.flips.up} 条，不变 ${stats.flips.same} 条`);
  for (const [pair, count] of stats.flips.pairs) console.log(`  ${pad(pair, 22)} ${padStartNum(count)}`);
  console.log("");

  table("标签", stats.tags);
  console.log("【信号贡献（命中次数 × 权重合计）】");
  if (stats.signals.length === 0) {
    console.log("  （无；旧版本日志没有 signals 字段，重启后新决策才有）");
  } else {
    for (const row of stats.signals) {
      console.log(`  ${pad(row.tag, 22)} 命中 ${padStartNum(row.count)} 次  权重合计 ${row.weightSum}`);
    }
  }
  console.log("");
  console.log("【任务书字数】");
  console.log(`  平均 ${stats.chars.avg}，P90 ${stats.chars.p90}，最大 ${stats.chars.max}，最小 ${stats.chars.min}`);
  console.log("");
}

/** 自动调参建议（v0.3.0）：根据已有统计给出可执行提示，不需要人工收样本分析。 */
function buildSuggestions(stats) {
  const tips = [];
  const total = stats.totals.inbox;
  if (total < 20) {
    tips.push(`样本 ${total} 条还偏少：先用默认阈值跑；累计到 20+ 条后再调 thresholds 更稳。`);
  }
  if (stats.totals.fromUnknown > 0 && total > 0) {
    tips.push(`${stats.totals.fromUnknown}/${total} 条父会话未显式设档（from:null）：插件按任务书独立定档，属正常场景。`);
  }
  if (stats.totals.appliedFailed > 0) {
    tips.push(`verify 未应用 ${stats.totals.appliedFailed} 条：检查 boot.log 是否有 select-failed / handler-error。`);
  }
  const skip = new Map(stats.skipReasons);
  if ((skip.get("warming") || 0) > 0) {
    tips.push(`出现 ${skip.get("warming")} 条 warming 跳过：多为热重载/重启后老会话（v0.2.7 起会自动补预热，旧日志可忽略）。`);
  }
  if ((skip.get("continuation-keep") || 0) > 0) {
    tips.push(`续接保护命中 ${skip.get("continuation-keep")} 条：这些会话保持继承档、未重评，属预期。`);
  }
  if (total >= 20) {
    const count = (key) => (stats.byTo.find(([value]) => value === key) || [])[1] || 0;
    const lowShare = (count("low") + count("minimal")) / total;
    const maxShare = count("max") / total;
    if (lowShare > 0.5) {
      tips.push(`低档(low/minimal)占 ${Math.round(lowShare * 100)}%：若任务实际不轻，可上调 high 门槛（thresholds 如 {"high":4}）或检查是否长文本被低估。`);
    }
    if (maxShare > 0.4) {
      tips.push(`max 占 ${Math.round(maxShare * 100)}%：可能被长文本/并发词主导，可上调 max 门槛（如 {"max":8}）后再看分布。`);
    }
    const weightSum = stats.signals.reduce((sum, row) => sum + row.weightSum, 0);
    const top = stats.signals[0];
    if (weightSum > 0 && top && top.weightSum / weightSum > 0.35) {
      tips.push(`信号 ${top.tag} 权重合计占 ${Math.round((top.weightSum / weightSum) * 100)}%：先确认它有没有误伤（结合标签与 head 对账）。`);
    }
    const capHits =
      stats.caps.filter(([key]) => key !== "(空)").reduce((sum, [, n]) => sum + n, 0) +
      stats.typeCaps.filter(([key]) => key !== "(空)").reduce((sum, [, n]) => sum + n, 0);
    if (capHits === 0) {
      tips.push("cap 一条都没命中：若确实有「只回答/只输出」或调研/评审任务，检查对应关键词是否被改写。");
    }
  }
  if (tips.length === 0) tips.push("未发现明显异常；继续积累样本即可。");
  return tips;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const logFile = path.join(args.logDir, "decisions.log");
  if (!fs.existsSync(logFile)) {
    console.error(`找不到 ${logFile}（插件还没运行过，或 --log-dir 指错了）`);
    process.exit(1);
  }
  let entries = readEntries(logFile);
  // 轮转后的历史在 decisions.log.1：合并读取，避免统计随轮转“缩水”
  const rotated = readEntries(`${logFile}.1`);
  if (rotated.length > 0) entries = [...rotated, ...entries];
  if (args.lines > 0) entries = entries.slice(-args.lines);
  const stats = buildStats(entries);
  stats.logFile = logFile;
  stats.rotatedRead = rotated.length;
  const suggestions = args.suggest ? buildSuggestions(stats) : undefined;
  if (args.json) {
    console.log(JSON.stringify(args.suggest ? { ...stats, suggestions } : stats, null, 2));
    return;
  }
  printReport(stats);
  if (args.suggest) {
    console.log("【调参建议】");
    for (const tip of suggestions) console.log(`  - ${tip}`);
    console.log("");
  }
}

main();
