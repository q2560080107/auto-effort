#!/usr/bin/env node
/**
 * AutoEffort（包名 auto-effort）/ install.mjs
 *
 * 把插件挂进某个 DSH profile（默认 desktop），幂等、可校验、可卸载：
 *   1. profile/plugins/<插件文件夹名>  →  插件目录的 Windows junction
 *   2. profile/node_modules/<包名>      →  profile/plugins/<插件文件夹名> 的 junction
 *   3. profile/package.json: dsh.profile.bundles 追加包名、dependencies 追加 link: 条目
 *
 * 用法：
 *   node install.mjs                       # 安装 / 修复（幂等）
 *   node install.mjs --check               # 只检查，不写任何东西；有问题时退出码 1
 *   node install.mjs --uninstall           # 卸载
 *   node install.mjs --dry-run             # 只打印将要做什么
 *   node install.mjs --profile other       # 指定 profile（默认 desktop）
 *   node install.mjs --profile-dir <dir>   # 直接指定 profile 目录（测试用）
 *
 * 说明：profile 目录约定为 %USERPROFILE%\.dsh\profiles\<profile>\。
 * 修改在 DSH 重启后生效；建议先关闭 DSH 再执行安装/卸载。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_PKG = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8"));
const PLUGIN_NAME = PLUGIN_PKG.name;
const FOLDER = path.basename(PLUGIN_DIR);

function fail(message) {
  console.error(`[错误] ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { check: false, uninstall: false, dryRun: false, profile: "desktop", profileDir: null, help: false, version: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") args.check = true;
    else if (arg === "--uninstall") args.uninstall = true;
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--profile") args.profile = String(argv[++i] || "desktop");
    else if (arg === "--profile-dir") args.profileDir = path.resolve(String(argv[++i] || ""));
    else if (arg === "--version" || arg === "-v") args.version = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else {
      console.error(`未知参数: ${arg}（--help 查看用法）`);
      process.exit(2);
    }
  }
  return args;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function linkState(linkPath, expectedReal) {
  let stat;
  try {
    stat = fs.lstatSync(linkPath);
  } catch {
    return "missing";
  }
  if (!stat.isSymbolicLink()) return "real-dir";
  let real;
  try {
    real = fs.realpathSync(linkPath);
  } catch {
    return "broken";
  }
  return real.toLowerCase() === fs.realpathSync(expectedReal).toLowerCase() ? "ok" : "wrong-target";
}

/** 只删链接本身（junction/symlink），绝不递归进目标目录。 */
function removeLink(linkPath) {
  const stat = fs.lstatSync(linkPath);
  if (!stat.isSymbolicLink()) throw new Error(`${linkPath} 不是链接，拒绝删除`);
  try {
    fs.unlinkSync(linkPath);
  } catch {
    fs.rmdirSync(linkPath);
  }
}

function ensureJunction(linkPath, targetPath, { apply }) {
  const state = linkState(linkPath, targetPath);
  if (state === "ok") return { changed: false, state };
  if (state === "real-dir") throw new Error(`${linkPath} 是真实目录，拒绝覆盖；请先手动移走`);
  if (apply) {
    if (state !== "missing") removeLink(linkPath);
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(targetPath, linkPath, "junction");
  }
  return { changed: true, state };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) {
    console.log(`${PLUGIN_NAME} v${PLUGIN_PKG.version}（install.mjs）`);
    return;
  }
  if (args.help) {
    console.log("用法: node install.mjs [--check] [--uninstall] [--dry-run] [--profile desktop] [--profile-dir <dir>] [--version]");
    return;
  }

  const profileDir = args.profileDir || path.join(os.homedir(), ".dsh", "profiles", args.profile);
  const profilePkgPath = path.join(profileDir, "package.json");
  const profilePkg = readJsonSafe(profilePkgPath);
  if (!profilePkg) fail(`找不到 profile: ${profileDir}（确认 profile 名，或用 --profile-dir 指定）`);

  const pluginsDir = path.join(profileDir, "plugins");
  const linkPath = path.join(pluginsDir, FOLDER);
  const nmLinkPath = path.join(profileDir, "node_modules", PLUGIN_NAME);
  const apply = !args.check && !args.dryRun;

  console.log(`插件: ${PLUGIN_NAME}  ${PLUGIN_PKG.version}`);
  console.log(`目录: ${PLUGIN_DIR}`);
  console.log(`profile: ${profileDir}`);
  console.log("");

  const issues = [];

  /* ---------------- 卸载 ---------------- */
  if (args.uninstall) {
    for (const [label, target] of [["plugins 链接", linkPath], ["node_modules 链接", nmLinkPath]]) {
      const state = linkState(target, PLUGIN_DIR);
      if (state === "missing") {
        console.log(`  - ${label}: 不存在，跳过`);
      } else if (state === "real-dir") {
        issues.push(`${label} 是真实目录，已跳过`);
        console.log(`  ⚠ ${label}: 是真实目录，已跳过`);
      } else if (apply) {
        removeLink(target);
        console.log(`  ✔ ${label}: 已删除`);
      } else {
        console.log(`  - ${label}: 将删除（dry-run）`);
      }
    }
    const next = JSON.parse(JSON.stringify(profilePkg));
    if (Array.isArray(next?.dsh?.profile?.bundles)) {
      next.dsh.profile.bundles = next.dsh.profile.bundles.filter((item) => item !== PLUGIN_NAME);
    }
    if (next.dependencies && typeof next.dependencies === "object") delete next.dependencies[PLUGIN_NAME];
    if (JSON.stringify(next) !== JSON.stringify(profilePkg)) {
      if (apply) fs.writeFileSync(profilePkgPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      console.log("  ✔ package.json: 已移除 bundles / dependencies 条目");
    } else {
      console.log("  - package.json: 无本插件条目，跳过");
    }
    if (issues.length) process.exitCode = 1;
    console.log("\n完成。重启 DSH 后生效。");
    return;
  }

  /* ---------------- 安装 / 检查 ---------------- */
  const pluginLink = ensureJunction(linkPath, PLUGIN_DIR, { apply: apply || args.check ? apply : false });
  report("plugins 链接", pluginLink, linkPath, apply);
  const nmLink = ensureJunction(nmLinkPath, linkPath, { apply: apply || args.check ? apply : false });
  report("node_modules 链接", nmLink, nmLinkPath, apply);

  const next = JSON.parse(JSON.stringify(profilePkg));
  let pkgChanged = false;
  next.dsh = next.dsh || {};
  next.dsh.profile = next.dsh.profile || {};
  if (!Array.isArray(next.dsh.profile.bundles)) next.dsh.profile.bundles = [];
  if (!next.dsh.profile.bundles.includes(PLUGIN_NAME)) {
    next.dsh.profile.bundles.push(PLUGIN_NAME);
    pkgChanged = true;
    console.log(`  ✔ package.json: bundles 追加 ${PLUGIN_NAME}`);
  } else {
    console.log("  - package.json: bundles 已包含");
  }
  if (!next.dependencies || typeof next.dependencies !== "object") next.dependencies = {};
  const wantedSpec = `link:plugins/${FOLDER}`;
  if (next.dependencies[PLUGIN_NAME] !== wantedSpec) {
    next.dependencies[PLUGIN_NAME] = wantedSpec;
    pkgChanged = true;
    console.log(`  ✔ package.json: dependencies[${PLUGIN_NAME}] = ${wantedSpec}`);
  } else {
    console.log("  - package.json: dependencies 已包含");
  }
  if (pkgChanged) {
    if (apply) {
      fs.writeFileSync(profilePkgPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    } else if (args.check) {
      console.log("  ⚠ package.json 缺少条目（运行 node install.mjs 自动修复）");
    } else {
      console.log("  - package.json: 将写入（dry-run）");
    }
  }

  if (args.check) {
    const bad = [pluginLink, nmLink].filter((item) => item.state !== "ok").map((item) => item.state);
    if (pkgChanged || bad.length) {
      console.log(`\n[检查未通过] ${pkgChanged ? "package.json 缺少条目；" : ""}${bad.length ? `链接状态: ${bad.join(", ")}` : ""}`);
      process.exitCode = 1;
    } else {
      console.log("\n[检查通过] 安装完整。");
    }
    return;
  }

  if (args.dryRun) {
    console.log("\n(dry-run) 未写入任何文件。");
    return;
  }
  console.log(`\n完成。重启 DSH 后生效；之后随时可用 node status.mjs 查看加载与决策。`);
}

function report(label, result, target, apply) {
  if (!result.changed) {
    console.log(`  - ${label}: 已正确指向 ${target}`);
    return;
  }
  const verb = result.state === "missing" ? "创建" : "修复";
  console.log(`  ${apply ? "✔" : "-"} ${label}: ${apply ? "已" : "将"}${verb} junction → ${target}`);
}

main();
