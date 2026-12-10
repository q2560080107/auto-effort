#!/usr/bin/env node
/**
 * AutoEffort（包名 auto-effort）/ update.mjs
 *
 * 在线更新检查（只读）与便利升级：
 *   node update.mjs --check            # 查最新版本（默认 npm registry）
 *   node update.mjs --check --json     # 机器可读
 *   node update.mjs --apply            # 下载并覆盖插件代码（需要 npm + tar 可用）
 *
 * 更新源优先级：--source <url> > DSH_SUBAGENT_EFFORT_UPDATE_URL > package.json update.url > npm latest。
 * --apply 只覆盖代码/文档文件，不动 boot.log / decisions.log / 状态文件。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8").replace(/^\uFEFF/, ""));
const CURRENT = PKG.version;
const DEFAULT_URL = "https://registry.npmjs.org/auto-effort/latest";

function parseArgs(argv) {
  const args = { check: false, apply: false, json: false, source: null, help: false, version: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") args.check = true;
    else if (arg === "--apply") args.apply = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--source") args.source = argv[++i] || null;
    else if (arg === "--version" || arg === "-v") args.version = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else {
      console.error(`未知参数: ${arg}（--help 查看用法）`);
      process.exit(2);
    }
  }
  if (!args.check && !args.apply && !args.help && !args.version) args.check = true;
  return args;
}

function updateUrl(args) {
  return args.source || process.env.DSH_SUBAGENT_EFFORT_UPDATE_URL || (PKG.update && PKG.update.url) || DEFAULT_URL;
}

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

async function fetchLatest(url) {
  const controller = typeof AbortController === "function" ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), 8000) : undefined;
  if (timer && typeof timer.unref === "function") timer.unref();
  try {
    const response = await fetch(url, { signal: controller && controller.signal, headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const version = data && (typeof data.version === "string" ? data.version : data.dist && typeof data.dist.version === "string" ? data.dist.version : null);
    if (!version) throw new Error("响应里没有 version 字段");
    return { version, url, data };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function reportJson(payload) {
  console.log(JSON.stringify(payload, null, 2));
}

function downloadAndApply(latest) {
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || ".", "auto-effort-update-"));
  const spec = `${PKG.name}@${latest}`;
  console.log(`\n[1/3] npm pack ${spec} …`);
  const pack = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["pack", spec, "--pack-destination", tmp], {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (pack.status !== 0) {
    console.error("[失败] npm pack 失败：请确认已安装 npm，或改用手动更新（见 README「更新」）。");
    process.exitCode = 1;
    return;
  }
  const tarball = fs.readdirSync(tmp).find((file) => file.endsWith(".tgz"));
  if (!tarball) {
    console.error("[失败] 没有找到下载的 .tgz");
    process.exitCode = 1;
    return;
  }
  console.log(`\n[2/3] 解压 ${tarball} …`);
  const extracted = path.join(tmp, "package");
  const untar = spawnSync("tar", ["-xzf", path.join(tmp, tarball), "-C", tmp], { stdio: "inherit" });
  if (untar.status !== 0 || !fs.existsSync(extracted)) {
    console.error("[失败] 解压失败（需要系统 tar；可用手动更新，见 README「更新」）。");
    process.exitCode = 1;
    return;
  }
  console.log(`\n[3/3] 覆盖插件代码（保留日志/状态文件）…`);
  const keep = new Set([
    "boot.log",
    "decisions.log",
    "decisions.log.1",
    "boot.log.1",
    ".auto-effort-state.json",
    ".dsh-subagent-effort-state.json",
  ]);
  let copied = 0;
  for (const name of fs.readdirSync(extracted)) {
    if (keep.has(name)) continue;
    const source = path.join(extracted, name);
    const target = path.join(PLUGIN_DIR, name);
    if (fs.statSync(source).isDirectory()) continue;
    if (fs.existsSync(target)) fs.copyFileSync(target, `${target}.bak-${CURRENT}`);
    fs.copyFileSync(source, target);
    copied += 1;
  }
  console.log(`\n完成：覆盖 ${copied} 个文件（旧文件备份为 *.bak-${CURRENT}）。`);
  console.log("下一步：在 DSH 里重载插件（插件管理器 disable → enable，或重启 DSH），然后 node status.mjs 确认版本。");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) {
    console.log(`auto-effort v${CURRENT}（update.mjs）`);
    return;
  }
  if (args.help) {
    console.log("用法: node update.mjs [--check] [--apply] [--json] [--source <url>] [--version]");
    return;
  }
  const url = updateUrl(args);
  let latest;
  try {
    latest = await fetchLatest(url);
  } catch (error) {
    if (args.json) reportJson({ current: CURRENT, url, ok: false, error: String(error && error.message ? error.message : error) });
    else {
      console.log(`当前版本: ${CURRENT}`);
      console.log(`检查更新失败（${url}）：${error && error.message ? error.message : error}`);
      console.log("离线环境下不影响插件使用；也可以稍后重试或 --source 指定镜像地址。");
    }
    process.exitCode = 1;
    return;
  }
  const newer = compareVersions(latest.version, CURRENT) > 0;
  if (args.json) {
    reportJson({ current: CURRENT, latest: latest.version, newer, url });
  } else {
    console.log(`当前版本: ${CURRENT}`);
    console.log(`最新版本: ${latest.version}（${url}）`);
    console.log(newer ? "发现新版本。" : "已是最新版本。");
    if (newer) {
      console.log("\n更新方式（任选）：");
      console.log("  1) 推荐：在 DSH 插件管理器里更新/重装 bundle（发版到 npm 或市场索引后可用）");
      console.log("  2) 自动：node update.mjs --apply（需要 npm + tar；保留日志与状态文件）");
      console.log("  3) 源码用户：git pull 后 node install.mjs，再在 DSH 里重载插件");
    }
  }
  if (args.apply && newer) downloadAndApply(latest.version);
}

main();
