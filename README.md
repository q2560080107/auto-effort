# 自动调节子代理推理强度（English name: **AutoEffort**） · v1.3.1

> 插件包名：`auto-effort` · 插件 id：`dsh-subagent-effort` · 中文名：自动调节子代理推理强度 · 英文名：AutoEffort
>
> npm: https://www.npmjs.com/package/auto-effort · GitHub: https://github.com/q2560080107/auto-effort
>
> **给 DSH 子代理装一个「自动推理档位」**：每个子代理按任务书难度自动选择 reasoning effort（off → minimal → low → medium → high → xhigh → max），主会话完全不受影响。

## 一键安装

```bash
dsh plugin --profile web add auto-effort
```

> 桌面 profile 等价命令：`dsh plugin --profile desktop add auto-effort`。
> 也可以用仓库自带脚本：`node install.mjs`（幂等安装到 desktop profile）。
> 安装后重启一次 DSH 加载插件，之后所有改动热生效。

## 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## 测试证据

![AutoEffort 自检与加载状态](docs/submission/auto-effort-selftest.png)

真实本机测试输出（`node selftest.mjs` → 84/84 通过；`node status.mjs` → v1.3.1 已加载、自检/健康巡检通过、在线更新最新；最近 3 条子代理定档日志）。

## 产品介绍

**一句话**：让子代理「该省省、该狠狠」——读文件、列函数这类任务自动降到低档，架构设计、复杂重构自动给到高档。对外分享时英文名就叫 **AutoEffort**（包标识 `auto-effort`）。

**它解决什么问题**

- 子代理默认继承父会话档位，而父会话常常是 max，于是「读三个文件」也跑最高推理档，慢、贵、没必要；
- 手动给每个子代理设档不现实——一次派单往往只有一句话；
- 一刀切调低会伤到真正困难的任务。

**核心特性**

| 能力 | 说明 |
| --- | --- |
| 自动难度分档 | 关键词 + 长度信号（中英双语），把任务书映射到 minimal / low / medium / high / max |
| 兜底约束 | 「只回答 / 一句话」压到 low；「只输出方案/大纲」封顶 high；调研、评审类默认封顶 high |
| 主会话硬隔离 | 只处理 `origin === "subagent"` 的会话，主会话零日志、零改动 |
| fork / 续跑安全 | seeded、续跑只降不升；「断点续接」类消息保持继承档，不误降 |
| 跨模型适配 | 读取模型真实支持的 reasoning efforts，夹取到最近档位，绝不硬塞 |
| 可解释 | 每条定档日志带 `signals` / `score` / `target` / `cap` / `typeCap`，为什么是这个档一目了然 |
| 可校准 | `thresholds` 自定义「分数 → 档位」；`stats.mjs --suggest` 自动给调参建议 |
| 自检 + 静默巡检 | 加载时 8 项 `selfcheck`；每 30 分钟静默健康巡检，异常才写 `alert` |
| 重启不丢状态 | 每条定档与模型能力缓存落盘（`.auto-effort-state.json`），热重载/重启后老会话不重复定档、不冷启动 warming |
| 隐私默认 | 日志默认**不写任务正文**（`logHeadChars: 0`），只留分数/标签/信号 |
| DSH 兼容层 | effort/route/select 签名/会话字段都做兼容读取；inbox 钩子缺失时从会话消息回退定档，并报 `inbox-hook-missing` |
| 在线更新 | 启动时异步检查 npm latest（`update-available` 写日志、`status` 展示）；`node update.mjs --check` 手动检查、`--apply` 便利升级 |
| 运维工具 | `status`（一屏现状）、`stats`（分布/信号/建议，自动合并轮转日志）、`install`（幂等安装/校验/卸载） |
| 分享就绪 | `.gitignore` 排除日志与状态文件、`npm pack` 只带代码与文档、`--version`/退出码统一 |

**适用**：用 DSH 派发子代理、希望自动平衡推理成本与质量的用户，尤其是「父会话 max + 大量简单子代理」的场景。

**不适用**：需要按语义/上下文精细判断档位的极端场景（本插件是启发式规则）；完全不使用子代理的工作流。

**快速开始**

```powershell
node .\install.mjs   # 幂等安装到 desktop profile（两条 junction + package.json）
node .\status.mjs    # 看版本、加载自检、健康巡检、最近决策
```

安装/升级后需要让 DSH 重新加载插件（重启 DSH，或在插件管理器里对插件 `dsh-subagent-effort`（AutoEffort）做一次 disable → enable 热重载）。

> 下面开始是实现细节（工作原理、打分规则、配置、版本记录）；只想用的话可以直接跳到「安装」「验证」。

## AutoEffort (English)

**AutoEffort** (`auto-effort`) is a small Cordis plugin for DeepSeek Harness (DSH) that automatically picks the reasoning effort (`off → minimal → low → medium → high → xhigh → max`) for **subagents**, based on each task text — simple read/list tasks drop to `low`, architecture/refactor tasks rise to `high`/`max` — while **main sessions are never touched** (zero logs, zero changes).

- Heuristic difficulty scoring (Chinese + English) with output/task-type caps and fork/resume safety.
- Explains every decision (`signals`, `score`, `target`, `cap`); configurable `thresholds`; `stats.mjs --suggest` for tuning.
- Self-check on load, silent health loop, `status` / `stats` / `install` tooling, privacy switch (`logHeadChars: 0`).
- Ready to share: `.gitignore` keeps runtime logs out, `npm pack` ships only code and docs.

Detailed docs below are in Chinese. Quick start: `node install.mjs`, then reload the plugin in DSH (restart, or disable → enable it in the plugin manager); verify with `node status.mjs`.

## 工作原理（为什么用 inbox/inserted 定档）

子代理首轮启动的时序（`@deepseek-ai/dsh-agent-loop/src/inbox.ts:223-228`）：

```
manager materialize → agent created          // serial 事件：插件在这里预热能力缓存（await）
manager 投递开场任务书 → inbox.splice(...)
  session.append('agent/inbox/spliced', …)   // 发布中，此时不能 append
→ dispatch.emit('agent/inbox/inserted', { agent, message })   // 发布已结束 ✅
→ wakeDriver → turn/start → preStep { model.current() }        // 读到插件刚 select 的档位
```

之所以选 `agent/inbox/inserted` 而不是 `turn/start`：

- `turn/start` 由 `session.append` 同步派发，此时 `agent.model.select()` 内部的 `session.append('model/selection')` 会触发 session 重入保护并被框架拒绝；
- `inbox/inserted` 在 append 发布结束之后才 emit，select 合法，且发生在首轮 `turn/start` 之前，`preStep` 读到的就是新档位；
- 任务书文本也从该事件的 message 直接取得，无需额外读取会话。

插件还保留一个**只读**的 `turn/start` 核对监听：每会话一次，把「期望档 vs 实际档」写进 `decisions.log`（`via:"verify"`），绝不 select。若派单没经过 inbox 抓取，会记 `skip:"missed-inbox"`，便于排障。

## 公开分享 / 隐私

这套插件可以直接公开（GitHub / 打包发给别人），注意三件事：

1. **不要提交运行时日志**：`boot.log` / `decisions.log` 里有 `head`（任务书开头 160 字）和本地路径。`.gitignore` 已默认排除 `*.log`；打包用 `npm pack` 时 `files` 白名单也不会带上它们。
2. **分享日志前先脱敏**：`logHeadChars` 默认已是 `0`（不写任务正文），正常产生的日志不含任务文本；只有旧版本日志或你手动调大过 `logHeadChars` 才需要清理/脱敏。状态文件 `.auto-effort-state.json` 只含会话 id 与档位，同样已在 `.gitignore` 中排除。
3. **安装路径因机器而异**：README 里的 `C:\path\to\自动调节子代理推理强度`、`%USERPROFILE%\.dsh\profiles\desktop` 都是占位符；`install.mjs` 会按插件自身所在位置自动推导真实路径，不需要改代码。

发布前建议跑一遍：

```powershell
node .\selftest.mjs          # 79/79
node .\stats.mjs --suggest   # 看一眼分布与建议
npm pack --dry-run           # 确认包里只有代码/文档，没有日志
```

## 1.3.1（正式发布）

- npm：`auto-effort@1.3.1` 已发布（https://www.npmjs.com/package/auto-effort）；
- GitHub：https://github.com/q2560080107/auto-effort（含 `v1.3.0` / `v1.3.1` tag、Actions 自动发版 workflow）；
- `package.json` 补 `homepage` / `repository` / `bugs`，npm 页面可直接跳源码仓库；
- DSH 插件市场索引：`market/index.json` 已指向该版本。

## 1.3.0（发布准备）

- **npm 包名改为 `auto-effort`**（原 `dsh-subagent-effort`），短、好记、与英文名 AutoEffort 对应；
- **插件 id / cordis patch id 仍为 `dsh-subagent-effort`**：entryId、热重载、已有配置都不受影响；
- 状态文件改名为 `.auto-effort-state.json`，启动时自动迁移旧状态文件；
- 在线更新源改为 `registry.npmjs.org/auto-effort/latest`。

## 1.2.1（更名）

- 中文名：**自动调节子代理推理强度**（原「子代理推理强度」），插件文件夹同步改名；
- 英文名：**AutoEffort**（原「Subagent Effort」），更短好记；
- 插件 id `dsh-subagent-effort`、配置项、日志字段**保持不变**，升级只需重跑安装/重载。

## 1.2.0（DSH 兼容层 + 在线更新）

- **DSH 兼容层**：不再只是“注册失败不崩”，而是尽量跟随适配——
  - 模型选择：effort 读取兼容 `reasoningEffort / reasoning_effort / effort / reasoning.effort`，provider/model 兼容嵌套 `route`；
  - `model.select` 依次尝试 `{provider,model,reasoningEffort}` → `{reasoningEffort}` → 字符串三种签名，命中退化签名会记 `select-compat`；
  - 会话识别：`origin` 兼容 `subagent / child-agent / delegate…`，`isSeeded / depth / firstLiveSeq` 都做了别名兜底；
  - **inbox 钩子缺失回退**：若 `agent/inbox/inserted` 不再送达，`turn/start` 会从会话消息里取任务书，延迟到 append 发布结束后重新 select（日志 `via:"fallback"`）；健康巡检会报 `inbox-hook-missing`。
- **在线更新**：插件启动时异步检查 npm 上的 latest（`update-available` / `update-ok` / `update-check-failed` 写 `boot.log`，`status.mjs` 展示）；新增 `update.mjs`：
  - `node update.mjs --check` 检查最新版本并给出更新方式；
  - `node update.mjs --apply` 自动下载并覆盖代码/文档（保留日志与状态文件，旧文件备份 `*.bak-<旧版本>`）；
  - 更新源可用 `--source` / `DSH_SUBAGENT_EFFORT_UPDATE_URL` / `package.json.update.url` 覆盖。
- 自检扩充到 **84 条断言**（新增兼容层 5 条）。

## 1.1.0（稳定版）

- **状态持久化**：`decided`（每会话定档结果）与模型能力缓存落盘到日志目录的 `.auto-effort-state.json`（原子写、最多 500/100 条、能力缓存 24h TTL）。热重载/重启后：老会话不会被重新定档，首条消息也不再冷启动 `warming`。
- **隐私默认**：`logHeadChars` 默认改为 `0`——日志默认不落盘任务正文，排障需要时再调大（如 `160`）。
- **脚本一致性**：`status` / `stats` / `install` 都支持 `--version`，未知参数统一 `exit 2`；`stats` 与 `status` 自动合并 `.1` 轮转日志，统计不再随轮转缩水。
- **容错**：事件监听注册失败不再让整个 apply 崩溃，改为记 `hook-warning` 并继续。
- 自检扩充到 **79 条断言**（新增持久化 4 条）。

## 1.0.0（正式版）

- **接口冻结**：配置项、日志字段、脚本参数（`status` / `stats` / `install` / `selftest`）到此稳定，后续只做兼容性修改。
- **能力齐备**：自动分档、输出/类型 cap、主会话隔离、fork/续跑保护、可解释日志、阈值校准、加载自检、静默健康巡检、隐私与分享支持。
- **真实环境验证**（截至 1.0.0 发布）：累计 91 次子代理定档、82 次 verify 核对全部 `applied:true`、0 条 `handler-error`；自检 **75/75** 全绿。
- 已知限制照旧如实列出（见「已知限制」），生产使用前建议先读一遍。

## 文件

| 文件 | 说明 |
| --- | --- |
| `index.js` | 插件本体（module-eval 打点、懒取 services、打分、改档、日志） |
| `status.mjs` | 只读运维自检：加载状态 / 生效配置 / 安装状态 / 最近决策（`npm run status`） |
| `stats.mjs` | 汇总 decisions.log：定档分布 / cap / 跳过原因 / 升降档 / 评分 / 标签 / 字数（`npm run stats`） |
| `install.mjs` | 幂等安装/修复/卸载/检查 profile 链接与 package.json（`npm run setup`） |
| `package.json` | `name: auto-effort`、`displayName: AutoEffort`，`dsh.bundle.patch: ./cordis.patch.yml` |
| `cordis.patch.yml` | bundle patch：`insert` 一行插件与默认 config |
| `selftest.mjs` | 假 ctx / 假 agents / 假 llm 的单元自检（**84 条断言**，`npm test` 或 `node selftest.mjs`） |
| `update.mjs` | 在线更新检查/便利升级（`--check` / `--apply`，默认查 npm latest） |
| `PUBLISHING.md` | 维护者发布指南（npm / GitHub / DSH 插件市场索引） |
| `market/index.json` | DSH 插件市场索引（format 1），指向 npm 上的 `auto-effort` |
| `.gitignore` | 排除运行时日志、状态文件与依赖/打包产物（公开仓库用） |
| `LICENSE` | MIT 许可证 |
| `boot.log` / `decisions.log` | 运行时产物（首次运行后生成），**不要提交进仓库** |
| `.auto-effort-state.json` | 持久化状态（decided + 能力缓存），运行时生成，已在 `.gitignore` 中排除 |

## 配置

```yaml
- id: dsh-subagent-effort
  name: auto-effort
  config:
    enabled: true
    onlySubagents: true      # 只管子代理；即使填 false 也会被硬性限制为只管子代理
    minEffort: minimal       # 子代理最低档
    maxEffort: max           # 子代理最高档
    fallbackEffort: medium   # 拿不到任务书文本时的兜底档
    seededScoring: true      # fork / 续跑也按任务书打分（只降不升）
    seededMinChars: 16       # 任务书短于该字数视为「继续」，保持继承档
    taskTypeCaps: true       # 调研/评审类封顶 high（有实现动词则不封顶）
    continuationKeep: true   # 断点续接消息保持继承档
    thresholds: { high: 3 }  # 可选：自定义分数→档位阈值（默认 medium≥1 / high≥3 / max≥6）
    log: true                # 写 boot.log / decisions.log
    logMaxBytes: 4194304     # 单个日志文件轮转上限（字节，默认 4MB，最小 1024）
    logHeadChars: 0          # 日志里任务书摘要长度（默认 0 = 不写任务正文；排障可设 160）
    persist: true            # 把 decided 与能力缓存落盘，热重载/重启后不重复定档
    compatFallback: true     # inbox 钩子缺失时，从会话消息取任务书做兼容回退
    updateCheck: true        # 启动时异步检查 npm latest
    # updateUrl: https://registry.npmjs.org/auto-effort/latest
    healthCheck: true        # 进程内静默健康巡检（只写 boot.log，不进会话）
    healthEveryMinutes: 30   # 健康巡检间隔（分钟）
```

> 每一项都可用 `DSH_SUBAGENT_EFFORT_*` 环境变量临时覆盖（变量名见 `cordis.patch.yml` 末尾注释），优先级更高。

## 打分规则

信号命中即加分（同一行只加一次，可叠加），按「正规软件开发」分级：

| 分 | 信号 |
| --- | --- |
| +3 | 架构/系统设计/跨模块重构/技术选型权衡；并发/竞态/死锁/内存泄漏/性能瓶颈定位 |
| +2 | 重构某模块、多文件改动（≥2 个页面/文件/模块/组件）、跨前后端联调、新功能模块/加功能 |
| +1 | 写页面/组件/接口/表单/样式、修 bug、写测试、改配置、写文档、分析/评审（评估/review/audit） |
| 0 | 只是读代码/查看文件（只打标签，不加分，避免「读取三个文件」被误判为中等任务） |

长度：任务书 > 4000 字 +2，> 1200 字 +1（封顶 +2）。整句寒暄（你好/谢谢/继续/ok）直接最低档。

分数 → 档位（**默认阈值**，可用 `thresholds` / 环境变量覆盖）：`≤0` → minimal，`≤2` → medium，`≤5` → high，`>5` → max。

最后**夹取**：目标档先进 `[minEffort, maxEffort]` 区间，再对齐到模型真实支持的最近档位（平票取高档；命中 cap 时平票取低档）。模型 `resolveModelInfo` 没有 `reasoning.efforts` 时本轮完全不动档（记 `no-reasoning`），绝不硬塞。

**输出约束 cap**：任务书出现「只回答 / 一句话 / 只要结论」→ 目标压到 `low`；出现「只输出 / 只给 / 只评估 / 只分析 / 只总结 / 简短 / 只要方案大纲」→ 封顶 `high`。cap 只降不升，且优先于就近对齐。

**fork / 续跑**：`isSeeded` 或 `firstLiveSeq > 0` 的会话，任务书 ≥ `seededMinChars`（默认 16）字就正常打分，但结果再与继承档取 min（只降不升）；短消息 / 寒暄 / 关闭 `seededScoring` 时保持继承档（`skip:"seeded-keep"`）。

> 打分表**中英双语**：英文任务书（`refactor … across 12 files`）同样按关键词打分，不会掉到最低档。

## 已知限制（缺点，先看清楚再决定要不要用）

1. **只对「派单时带任务书」的子代理有效**。插件靠 `inbox/inserted` 的开场消息打分；空消息只能退回 `fallbackEffort`。
2. **fork / 续跑只降不升**：`isSeeded` 或 `firstLiveSeq > 0` 的会话会按任务书打分，但结果不会超过继承档；任务书短于 `seededMinChars`（默认 16 字）或 `seededScoring:false` 时保持继承档。父会话 max、fork 子代理做大任务时仍是 max（上限由继承档决定，不会自动加档）。
3. **输出 cap 是启发式**：任务书里出现「只输出 / 简短」等字样就封顶 high，可能出现“任务其实很大，只是要求简报”的情况；需要时把 `maxEffort` 上调或改 `CAP_SOFT_RE`。
4. **打分是启发式，不是语义理解**：靠关键词 + 长度信号。中文/英文各一套；中英混写、只有代码没有描述、或者「看似简单实则大改」的任务可能判偏一档。可通过 `decisions.log` 的 `score/target/tags/signals` 复核（默认不落 `head`，需要时把 `logHeadChars` 调大），必要时调 `SIGNALS` 或阈值。
5. **首条消息可能 skip 一轮**：极少数情况下 `resolveModelInfo` 超过 2.5s 预热超时，先记 `warming`，下一条消息用缓存任务书补定档；或模型没有 reasoning 档位记 `no-reasoning`。能力缓存已持久化（1.1.0），热重载/重启后通常不再出现 `warming`。**不会再抛重入错误、不会改错档**。
6. **模型没有 reasoning 档位就完全不动**（如部分视觉/旧模型），这是保护而非故障。
7. **每个子代理的 inbox 消息都会过一遍 handler**：开销极小（内存 + 一次 Map 查找），但严格来说不是零；主会话在 handler 首行直接 return，零开销。
8. **日志无限增长被限制**：单文件超过 `logMaxBytes`（默认 4MB）自动轮转到 `.1`，`stats`/`status` 会合并 `.1` 读取；`decided` / 能力缓存会落盘（500 / 100 条上限），`pendingText` 仍在内存。
9. **安装依赖 profile 目录写权限**（junction + package.json），换 profile 或升级 DSH 后需重新确认加载。
10. **verify 监听只读**：如果某条派单没经过 `agent/inbox/inserted`（例如直接 adopt 一个已存在的会话），插件只会记 `missed-inbox` 不猜档。
11. **任务类型 cap 是启发式**：「调研 / 评审」类封顶 high 靠关键词判断，出现实现类动词即取消封顶；极端任务（如「调研并顺便重构」写成「调研…」）仍可能被判成纯调研而少给一档。可用 `decisions.log` 的 `typeCap` 或 `stats.mjs` 的「任务类型 cap 命中」复核，必要时关 `taskTypeCaps`。
12. **环境变量与配置文件都要重启才生效**（插件只在启动时加载）；`status.mjs` / `stats.mjs` 这类只读脚本不需要重启。
13. **自定义阈值同样要重启**，且 `thresholds` 只校验「档位名 + 正整数」，不保证改完的分布合理；建议先用 `stats.mjs` 看默认阈值下的评分分布，再小步改，并用自检确认逻辑没走样（改坏了只影响定档偏向，不会报错）。
14. **续接保护是关键词判断**：「继续/断点续接/resume」这类消息保持继承档，但若续接消息里其实包含一个明显更难的新任务，插件不会主动加档（可通过 `continuationKeep: false` 关掉，让续接消息重新打分）。
15. **隐私是“不写正文”而非零痕迹**：日志仍有 `score/tags/signals/route/sessionId`，可反推出任务类型；状态文件含会话 id。分享日志前请自行评估，`log=false` 可完全关闭日志。
16. **DSH 内部事件/字段依赖**：v1.2.0 已加兼容层（字段别名、select 签名退化、origin 变体、inbox 缺失回退），但 DSH 大版本若彻底改事件模型仍可能需要跟随适配；看 `boot.log` 的 `alert`（尤其 `inbox-hook-missing`）和 `update-available` 行即可发现。

## 日志（运行时证据）

`boot.log`（JSONL）：`module-eval`（pid/dir/version）、`apply-enter`（配置快照）、`state-loaded`（恢复的 decided/能力数量）、`selfcheck`（加载自检）、`health` / `alert`（静默健康巡检）、`health-loop`、`apply-done`、`capability`（每个 route 实际可用档位，`source: agent-created | inbox-warming | persisted`）、`capability-prewarm`、`capability-failed`、`config-warning`、`hook-warning`、`handler-error`。

`decisions.log`（JSONL）：每个子代理每次定档一行，`via` 区分路径：

```json
{"t":"...","kind":"subagent","session":"...","turn":1,"depth":0,"via":"inbox-inserted","from":"max","to":"low","target":"minimal","unchanged":false,"first":true,"score":0,"tags":["read-code"],"signals":[{"tag":"read-code","weight":0}],"chars":19,"route":"provider/model","head":"读取这三个文件…"}
{"t":"...","kind":"subagent","session":"...","turn":1,"depth":0,"via":"verify","expected":"low","actual":"low","applied":true}
```

- `signals`：命中信号明细；`lengthBonus`：长度加分（0 时省略）；`typeCap`：任务类型预设封顶。

- `target`：cap / 夹取之前算出的目标档（调参看它最直观）；`cap`：`brief-cap` / `plan-cap` / `inherited`；`seeded`：来自 fork/续跑。
- 跳过时：`{"kind":"subagent","session":"...","skip":"no-model|no-reasoning|capability-failed|warming|seeded-keep|continuation-keep|no-usable-effort|select-failed|missed-inbox|handler-error","route":"...","from":"max","chars":19,"head":"…"}`。

## 更新（你发版后，用户怎么更新）

维护者发版：`npm version <x.y.z>` + `npm publish`（`private:false`、MIT、`files` 白名单都已就绪）。

用户侧三种方式，从推荐到手动：

1. **DSH 插件管理器**（推荐）：包发到 npm 或市场索引后，用户在插件管理器里更新/重装 bundle，插件本身不用改。
2. **便捷脚本**（源码 / junction 安装用户）：
   ```powershell
   node update.mjs --check   # 看当前版本、最新版本与更新方式
   node update.mjs --apply   # 下载最新版并覆盖代码（保留日志/状态文件，旧文件备份 *.bak-<版本>）
   ```
   然后在 DSH 里 disable → enable 热重载（或重启），`node status.mjs` 确认版本。
3. **全手动**：`git pull`（或重新解压）→ `node install.mjs` → 重载插件。

插件自身也会在启动时异步检查（`updateCheck: true`）：有新版本记 `boot.log` 的 `update-available`，`status.mjs` 显示「⬆ 发现新版本 x.y.z」；离线或还没发布时只记 `update-check-failed`，不影响使用。想关掉：`updateCheck: false` 或环境变量 `DSH_SUBAGENT_EFFORT_UPDATE_CHECK=false`。

> `--apply` 需要本机有 npm 与 tar；失败时会打印手动更新指引。

> 维护者发版/投稿到 npm、GitHub、DSH 插件市场的完整步骤见 [`PUBLISHING.md`](./PUBLISHING.md)；市场索引在 `market/index.json`。

## 安装

自动化（推荐，幂等，可反复跑）：

```powershell
node C:\path\to\自动调节子代理推理强度\install.mjs            # 安装/修复
node C:\path\to\自动调节子代理推理强度\install.mjs --check    # 只检查（缺失时退出码 1）
node C:\path\to\自动调节子代理推理强度\install.mjs --uninstall # 卸载链接与条目
```

手工等价步骤：

1. 工作区源码：`C:\path\to\自动调节子代理推理强度\`
2. Junction 1：`%USERPROFILE%\.dsh\profiles\desktop\plugins\自动调节子代理推理强度` → 上述源码目录
3. Junction 2：`%USERPROFILE%\.dsh\profiles\desktop\node_modules\auto-effort` → Junction 1
4. `%USERPROFILE%\.dsh\profiles\desktop\package.json`：
   - `dependencies` 增加 `"auto-effort": "link:plugins/自动调节子代理推理强度"`
   - `dsh.profile.bundles` 末尾追加 `"auto-effort"`
5. **完全退出 DSH 再启动**（插件只在启动时加载，刷新窗口无效）

## 验证

```powershell
# 1. 自检（无需重启；当前 84/84 通过）
node C:\path\to\自动调节子代理推理强度\selftest.mjs

# 1b. 决策统计（定档分布 / cap / 跳过原因 / 升降档）
node C:\path\to\自动调节子代理推理强度\stats.mjs

# 1c. 统计 + 自动调参建议（不用人工收样本）
node C:\path\to\自动调节子代理推理强度\stats.mjs --suggest

# 2. 一屏看现状（加载版本/生效配置/安装状态/最近决策）
node C:\path\to\自动调节子代理推理强度\status.mjs
node C:\path\to\自动调节子代理推理强度\status.mjs --json --lines 20

# 3. 安装自检（junction + package.json，退出码 0 表示完整）
node C:\path\to\自动调节子代理推理强度\install.mjs --check

# 4. 裸包名可解析
node -e "const{createRequire}=require('node:module');console.log(createRequire(process.env.USERPROFILE+'/.dsh/profiles/desktop/package.json').resolve('auto-effort'))"

# 5. 配置合成（desktop profile 受保护，用 junction 别名）
& "E:\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" --profile desktop-verify --dump-config | Select-String -Context 0,9 "auto-effort"
```

重启后核对（`decisions.log` 在插件目录）：

- 让主代理派一个「读取这三个文件，把导出函数和参数列出来」的小子代理 → 出现 `kind:"subagent" via:"inbox-inserted" first:true from:"max" to:"low"`，紧随 `via:"verify" applied:true`；
- 再派一个「重构多个页面/设计组件库规范」的子代理 → `to:"max"`（已是最高档则 `unchanged:true`）；
- 派一个英文任务书（`read these three files…` / `refactor … across 12 files`）验证双语打分；
- 用 fork/spawn 派生、任务书写得较长的子代理 → 出现 `seeded:true` 的定档行（只降不升）；派生后只发「继续」这类短消息 → `skip:"seeded-keep"`，档位保持继承值；
- `boot.log` 能看到 `apply-done`、`capability-prewarm`、`capability` 三类行，且没有 `handler-error`；
- 主会话自己的档位不会出现在 `decisions.log` 里（这是设计）。
