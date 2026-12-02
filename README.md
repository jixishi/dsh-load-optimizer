# dsh-load-optimizer

DSH 会话加载优化插件。合并自两个参考插件中「在 0.2.2-rc.5 仍然有效」的优化点：

- **dsh-session-load-tuner**（Richard2091）：客户端首屏/翻页历史窗口调小 + 懒加载。
- **dsh-optimizer**（mengyihh233）：会话体检 / 旧·大会话归档 / 空会话清理。

两个参考插件的另一处“招牌机制”经核查在当前版本已失效或冗余，本插件**有意剔除**：

| 参考点 | 现状（0.2.2-rc.5） | 处置 |
|---|---|---|
| optimizer：`history` 分页跳过 `assistant/chunk` | v4 会话日志不再逐条持久化 `assistant/chunk`（按 attempt 折叠为 `assistant/attempt`），且分页代码在打包 `app.asar` 内不可写 | 剔除 |
| tuner：WebSocket permessage-deflate 压缩开关 | 网关 `websocketCompression` 默认 `"deflate"`，发送端已按阈值压缩 | 剔除 |

## 能力

- 设置 → **会话加载优化**：
  - 加载窗口：首屏条数上限、至少消息数、至少轮次、懒加载开关（存 localStorage，下次打开会话生效）。
  - 会话体检：会话总数 / 占用 / 空会话 / 大会话；问题清单可逐项「修复」或「一键优化全部」。
  - 操作日志。
- 模型工具：
  - `load_optimizer_audit`：体检（列出最大的会话）。
  - `load_optimizer_archive`：按天/大小归档旧大会话（移动目录到 `sessions-archive`，可恢复）。
  - `load_optimizer_cleanup`：空/损坏会话清理（默认 dryRun，只列候选）。

## 边界

- 归档/清理是**移动目录**到 `$DSH_HOME/sessions-archive`（不直接删除，可手动移回）。
- 只读会话目录的大小/mtime 等元数据，不读取会话内容。
- 窗口参数改动在下次打开会话（或刷新页面）生效；不触碰 dsh 源码、不修改部署文件。

## 默认值与依据（0.2.2-rc.5 实测）

- 首屏条数上限默认 **60**（非 120）。原因：当前版本首屏页大小由 `turnWindow(minTurns=2)`（尾两轮≈400 事件/≈1.29MB）决定，`maxMessages=120` 触发不到、与原生 500 完全相同（无收益）；取 60 才成为约束，首页 ≈1289KB→≈774KB（约 -40%）。尾部轮次巨大的会话收益最明显，普通会话基本不受影响。
- 实测环境：独立 `DSH_HOME`，复制宿主 375 个会话/252MB；最大会话 16.2MB、11551 事件。详见 `docs/DETAIL.md`。

## 安装（本地目录）

把本目录作为本地 bundle 安装到 profile 的 `dsh.profile.bundles`，重启 dsh web 生效。详见 `docs/DETAIL.md`。
