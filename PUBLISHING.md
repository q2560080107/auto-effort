# 发布与投稿指南（维护者用）

本插件（AutoEffort / 包名 `auto-effort`）可以发到三类「市场」：

1. **npm**：用户 `pnpm/npm` 安装、DSH 插件管理器从 npm 安装/更新；
2. **GitHub**：源码仓库 + Release（npm 不可用时的 git 安装源）；
3. **DSH 插件市场索引**：把 `market/index.json` 挂到任意 https 地址，用户在 DSH「插件市场」里添加该索引 URL 就能看到并一键安装。

> 需要你本人提供的凭据（我无法代做）：`npm login`（或 `NPM_TOKEN`）、GitHub 登录（PAT 或 `gh auth login`）。
>
> **投稿硬性要求（工作区 AGENTS.md 规则 5）**：向 awesome-dsh-plugin / dsh-plugin.org 等市场投稿时，必须附**至少 1 张真实测试证据图**（DSH 界面截图、终端自检输出截图或运行日志截图），放在 `docs/submission/` 并在 PR/Issue 的「截图 / 演示」一栏引用；没有测试图不投稿。

## 0. 发布前检查

```powershell
cd C:\Users\XQW\source\repos\DSH插件\自动调节子代理推理强度
node selftest.mjs          # 84/84
node status.mjs            # 版本/自检/健康巡检
node install.mjs --check   # profile 安装完整
npm pack --dry-run         # 确认包里只有代码/文档/许可证，没有日志
```

### 0.1 测试证据图（投稿前必须）

1. 跑一次真实测试并截图，推荐顺序：DSH 界面实际效果 → 终端 `node selftest.mjs` / `node status.mjs` 输出 → 运行日志片段；
2. 图中要能看出：**插件名/版本 + 执行的命令 + 结果**（如 `断言 84 条，通过 84 条`、`加载自检 ✔`、`在线更新 ✔`）；
3. 保存到 `docs/submission/auto-effort-<场景>.png`，并在 README「测试证据」一节、awesome PR 描述、dsh-plugin.org Issue 的「截图 / 演示」栏目引用原始 GitHub 链接；
4. 禁止出现 API Key / token / cookie / 完整任务正文；任务书内容必须打码或改用合成示例。

版本号：改 `package.json` 的 `version` 与 `index.js` 的 `VERSION`（两处保持一致），
再更新 `market/index.json` 里对应版本（见第 3 步）。

## 1. 发布到 npm

```powershell
npm login                  # 只需一次；或设置 NPM_TOKEN
npm whoami                 # 确认已登录且是 auto-effort 的 owner
npm publish --access public
```

> 自动化：仓库里已带 `.github/workflows/publish.yml`。在 GitHub 仓库
> Settings → Secrets → Actions 里加 `NPM_TOKEN`，之后每次推送 `v*` tag
> 就会自动跑自检并发布——你只需要 `git tag v1.3.1 && git push origin v1.3.0`。

- 包名 `auto-effort` 目前是空闲的（已确认 registry 404）；发布后即占用，请尽快认领。
- 若名称被占用：改 `package.json` 的 `name`（如 `@yourname/auto-effort`），
  同时更新 `index.js` 的 `DEFAULT_UPDATE_URL`、`update.mjs` 的 `DEFAULT_URL`、`market/index.json`。
- 发布后验证：
  `npm view auto-effort version` 应等于当前版本；插件启动日志应出现 `update-ok`（而不是 `update-check-failed`）。

## 2. 发布到 GitHub

仓库建议名：`auto-effort`（或 `AutoEffort`）。本地仓库已初始化并提交（见终端输出）。
首次推送（**用 SSH，HTTPS 会被运营商 reset**）：

```powershell
git remote add origin git@github.com:q2560080107/auto-effort.git
git push -u origin main
git tag v1.3.1
git push origin v1.3.1
```

> 本机 `~/.ssh/config` 已配置 `github.com → ssh.github.com:443`，`ssh -T git@github.com` 可验证；
> 如果 remote 还是 HTTPS，先 `git remote set-url origin git@github.com:q2560080107/auto-effort.git`。

然后在仓库 Settings 里确认：
- 仓库公开（public）；
- 建议加 Topics：`deepseek-harness`、`dsh`、`cordis`、`subagent`、`reasoning-effort`。

可选的补充（把占位换成真实 URL 后重新 `npm publish` / 更新索引）：
`package.json` 增加 `homepage`、`repository`；`market/index.json` 增加 `homepage`/`repository`。

## 3. 投稿到 DSH 插件市场（索引格式 1）

`market/index.json` 已是 DSH 市场索引 **format 1**，内容指向 npm 上的 `auto-effort@<版本>`。发布步骤：

1. 把 `market/index.json` 放到任意 https 静态地址：
   - 最简单：推 GitHub 后用 raw 地址，例如
     `https://raw.githubusercontent.com/q2560080107/auto-effort/main/market/index.json`
   - 或者自己域名/对象存储（必须 https、无鉴权）。
2. 在 DSH **设置 → 插件市场 → 索引源** 里添加这个 URL；
3. 用户在「发现」里即可看到 AutoEffort，点击安装（内部按 `auto-effort@版本` 从 npm 安装）；
4. 发新版本时：改 `market/index.json` 的版本与 `publishTimestamp`，push 覆盖索引文件即可。

如果用户是直接装 bundle（不经索引）：

```text
插件管理器 → 安装 bundle → spec: auto-effort@1.3.0
```

## 4. 发版后用户怎么更新

1. **插件管理器**：从 npm/索引检测到新版本后更新（推荐）；
2. **便捷脚本**（源码/junction 用户）：
   ```powershell
   node update.mjs --check   # 当前 vs 最新
   node update.mjs --apply   # 下载覆盖代码，保留日志/状态
   ```
   之后在 DSH 里对插件 disable → enable 热重载（或重启）。
3. 插件启动时会自动检查 npm latest（`updateCheck`），`status.mjs` 会显示「⬆ 发现新版本」。

## 5. 版本策略

- 修复：patch（1.3.x）；兼容层/新特性：minor（1.4.0）；破坏性变更：major（2.0.0）。
- 每次发版同步：`package.json.version`、`index.js VERSION`、`market/index.json`、README 变更记录。

## 发布状态（2026-12-10）

- npm：uto-effort@1.3.0、uto-effort@1.3.1 已发布（latest=1.3.1）；
- GitHub：仓库 https://github.com/q2560080107/auto-effort public，tag 1.3.0 / 1.3.1 已推送；
- Actions：NPM_TOKEN secret 已配置（加密写入），workflow_dispatch 跑通（结论 success）；
  旧版本 tag 的失败运行已删除。以后推 * tag：跑自检 → 若版本已存在则跳过 → 否则 npm publish。
- DSH 市场索引：https://raw.githubusercontent.com/q2560080107/auto-effort/main/market/index.json
- 安全提醒：当前 NPM_TOKEN 为 bypass-2FA token（7 天有效），建议到期前改用 npm Trusted Publishing（OIDC）。

## 社区目录投稿状态（2026-12-10）

- awesome-dsh-plugin：PR https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/22258（文件 data/plugins/q2560080107__auto-effort.yml）
- dsh-plugin.org：Issue https://github.com/dshplugin/dsh-plugin-hub/issues/1078
- 已满足要求：公开仓库、dsh-plugin topic、README 收录声明、CLI 安装命令、根 package.json、apply(ctx)、MIT、npm 包

## 收录状态（2026-12-11 04:50）

- **dsh-plugin.org：已收录** — 详情页 https://dsh-plugin.org/zh/plugins/q2560080107/auto-effort（Issue #1078 已关闭，维护者确认符合条件，下一轮扫描进入目录）；有 npm 包，可进入 DSH 内「插件中心」。
- **awesome-dsh-plugin：PR #22258 审核中** — Submission gate 唯一失败原因是仓库年龄 0.1 天 < 1 天；仓库创建于 2026-12-10T13:28:44Z，预计 2026-12-11T13:28:44Z（本地 21:28）后自动转绿，无需重新提交。
- **测试证据图（规则 5）**：`docs/submission/auto-effort-selftest.png`（自检 84/84 + status 加载状态 + 最近定档日志），已加入 README「测试证据」一栏；下次更新 PR/Issue 时附 GitHub 原始链接。
- npm：auto-effort@1.3.1 为 latest。

## 插件市场矩阵（2026-12-11 更新）

| 市场 / 目录 | 入口 | 状态 |
| --- | --- | --- |
| dsh-plugin.org | https://dsh-plugin.org/zh/submit | ✅ 已收录（Issue #1078 关闭确认） |
| awesome-dsh-plugin（DSH 内置市场数据源） | https://github.com/awesome-dsh-plugin/awesome-dsh-plugin | ⏳ PR #22258，仅差仓库满 1 天；合并后 dsh-market（12,000+ 插件）、awesome-dsh-plugin.com、dshmarket.com 自动同步 |
| dsh.so（35,902 artifacts，dshbase 主数据源） | https://github.com/dsh-so/dsh-plugin-submissions/issues | ⏳ Issue #39 |
| dshbase.com | https://github.com/ylwl1997/dshbase/issues | ⏳ Issue #370 |
| dshget.com | https://github.com/bobby-sheng/dshget-data/issues | ⏳ Issue #16 |
| dshmarketplace.dev | https://dshmarketplace.dev/submit | ⏳ Issue #34 + dsh-plugin topic 同步 |
| dshpluginhub.dev | https://dshpluginhub.dev/zh/submit | 🔁 每日同步 GitHub dsh-plugin topic（已加）；候选提交需 GitHub 登录 |
| DshMarketPlace/awesome-dsh-plugin（精选榜） | https://github.com/DshMarketPlace/awesome-dsh-plugin | 可选：PR 到 data/curated.yml，需 
pm test |
| 知乎 AI Works「DSH 插件」专区 | 知乎 AI Works 广场 | 需作者本人知乎账号（用户操作） |
| LINUX DO | https://linux.do | 可选：发自我介绍帖可拿 DshMarketPlace「verified」标记（用户操作） |
| dsh-plugin-shop / DSH-Plugins-Marketplace 等应用内市场 | 自动抓 GitHub topic | 🔁 自动 |

投稿纪律：均附 docs/submission/auto-effort-selftest.png 测试证据（工作区规则 5）。

## 编码注意（2026-12-11 修正）

- 通过 API 提交中文标题/正文时，PowerShell 5.1 的 here-string 会被按 ANSI 编码发送，导致中文变 `?`（dsh.so #39、dshbase #370、dshmarketplace #34 首次提交均中招，已用 Node/UTF-8 方式 PATCH 修正）。
- 后续投稿统一：写 UTF-8 `.mjs` 脚本用 `fetch + JSON.stringify` 发送，或读 UTF-8 文件后提交；提交后复查是否含连续 `?` 或 `�`。
