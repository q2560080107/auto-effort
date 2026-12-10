# 投稿测试证据

本目录存放投稿到插件市场时引用的**真实测试证据图**（工作区 AGENTS.md 规则 5）。

## 要求

- 至少 1 张，能看出「插件名/版本 + 执行的操作 + 结果」；
- 推荐顺序：DSH 界面实际效果截图 → 终端 `node selftest.mjs` / `node status.mjs` 输出截图 → 运行日志片段；
- 禁止包含 API Key、token、cookie、完整任务正文等敏感信息。

## 命名

`auto-effort-<场景>.png`，例如：

- `auto-effort-selftest.png` —— 自检与加载状态输出；
- `auto-effort-ui.png` —— DSH 插件管理器中已安装/已加载的界面；
- `auto-effort-decision.png` —— 子代理定档日志片段。

在 README「测试证据」、awesome PR「截图 / 演示」、dsh-plugin.org Issue 对应栏目里用 GitHub 原始链接引用。
