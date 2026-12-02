# 会话加载优化 · 详情

## 这是什么
DSH 打开/切换长会话慢的主要成本在“一次载入多少历史事件”。原生首屏窗口是
`maxMessages: 500`（`HISTORY_PAGE_OPTIONS`），对大会话一页会带上千事件。本插件把
首屏与翻页窗口改成可配置的更小值，并在滚动到接近顶部时自动加载上一页；同时提供会话
体检与归档/清理，帮助把长期不用的会话移出加载范围。

## 合并来源与取舍
合并 `mengyihh233/dsh-optimizer` 与 `Richard2091/dsh-session-load-tuner` 的有效点：
- 保留：客户端窗口调小、懒加载；会话体检、归档、清理。
- 剔除并说明原因：
  - `history` 跳过 `assistant/chunk` 补丁：当前 v4 会话日志无 `assistant/chunk`（流式增量按
    attempt 折叠为 `assistant/attempt`），且分页代码在 `app.asar` 内不可写。
  - WebSocket 压缩开关：网关 `websocketCompression` 默认 `deflate`。

## 参数
| 字段 | 默认 | 说明 |
|---|---|---|
| 首屏条数上限 maxMessages | 60 | 替代原生 500，20–500 |
| 至少消息数 minMessages | 50 | 须 ≤ 首屏条数 |
| 至少轮次 minTurns | 2 | 1–50 |
| 懒加载 lazyLoad | 开 | 滚到接近顶部自动点「加载更早」 |

> 为什么默认 60 而不是 120：0.2.2-rc.5 的首屏页大小实际由 `turnWindow(minTurns=2)` 决定
> （尾两轮约 400 个事件/≈1.29MB）。实测 `maxMessages=120` 根本触发不到、与原生 500 字节数完全
> 相同（无收益）；`maxMessages=60` 才会成为约束，把首页从 ≈1289KB 降到 ≈774KB（约 -40%）。
> 尾部轮次巨大时会话收益最明显；普通会话不受影响（其轮次窗口本就小于 60 条）。

## 工具
- `load_optimizer_audit`、`load_optimizer_archive`、`load_optimizer_cleanup`。

## 验证方式
在独立 DSH 环境（独立 `DSH_HOME` + 独立端口）安装后，打开设置页确认参数与体检正常；
打开会话时在控制台看到 `__dloStats` 计数增长、首帧 `session/follow` 的 `maxMessages`
为配置值，即窗口改写生效。
