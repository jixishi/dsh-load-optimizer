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

## v0.3.0 合并与来源归属

合并进本插件的能力与代码来源（均为 MIT，保留署名）：

| 能力 | 来源 | 说明 |
|---|---|---|
| fastTurnOutline 折叠加速（`lib/fast-turn-outline.js`） | dsh-large-proj-perf | 0.3 走 `sessionData.states.buildCell`，带等价性探针 |
| 分片 materialize（`lib/chunked-materialize.js` + `lib/patch-target.js`） | dsh-large-proj-perf | 0.1.3 形态签名校验，不符跳过 |
| 大会话预热（宿主 `startWarmup`） | 参考 dsh-perf-boost（已修正 DSH_HOME 与目录 mtime） | 只读、分段、可中断 |
| 长对话省渲染 / 窗口隐藏不排帧 / 空闲降帧 / 媒体懒加载 / 视口外暂停静音视频（客户端） | dsh-perf-boost | 按修复版重写 |

### 对 dsh-perf-boost issue 的修法
- #2 `--dpb-cis` 每 2.5s 重算导致历史加载后持续上移 → 取消周期重算，改用 `contain-intrinsic-size:auto <H>`（浏览器按元素记忆），只在挂载/切会话测一次。
- #3 `pre` 规则漏子选择器导致工具卡空白 → 不对 `pre` 应用 content-visibility（显式 `visible`），去掉嵌套 containment。
- #4 切会话停在最新上方 → 末尾 6 条保持可见、不设 `overflow-anchor:none`、启用后补一次 `scrollTop=scrollHeight`。
- #5 开关圆点被宿主 `corner-shape:superellipse` 削方 → 轨道/圆点加 `corner-shape:round`，颜色用 `--dsw-alias-*` 主题变量。

### 配置键（客户端 localStorage `dsh-load-optimizer:cfg`）
`maxMessages`(60) / `minMessages`(50) / `minTurns`(2) / `lazyLoad`(on) / `lazyList`(on) / `hiddenPause`(on) / `idleThrottle`(on) / `mediaLazy`(on) / `mediaPause`(on)。

### 实测（独立复刻环境：全部当前插件 + 全部会话副本）
- 启动后 `GET /dsh-load-optimizer/rpc {method:"load-optimizer/status"}` → `load.fastTurnOutline=active`、`load.chunkedMaterialize=active`。
- 12MB/11MB 大会话 `POST /api/session/page`：冷读约 0.9s、热读约 56–60ms，均成功、无报错。

## 0.3.x 实现现状（0.3.0-rc.1 实测）

### 加载与渲染
- fastTurnOutline：O(n²)→O(n)，30k turn 2351ms→1275–1548ms；10k turn 899ms→399–461ms。
- chunkedMaterialize：多帧 zstd，避免超大单串。
- memoryBudget：默认关（0）；压力集上 200 万事件逐事件估算开销过大，需要时用 `DSH_PERF_MEMORY_BUDGET_BYTES` 开启。
- renderTiming / historyBudget / backfill：默认关，可分别用 `DSH_PERF_*` 开启。
- heap 告警：常开。
- 0.3 已原生、不再移植：zeroCopyFork、coldWriteBack。

### 按需加载（lib/lazy-open.js）
- 仅接管 `sessionData.open(id,{mode:'read'})`；写打开与任意异常回退 `originalOpen`。
- `header/eventCount` 取自 `sessionPersistence.stat(id)`，不再解析原生扁平 header，根除 `reading 'id'`。
- JSONL：首屏 `readTail` 只解尾帧；`readWindowIndexed` 从尾向前只解命中帧；`LineReader` 顺序流式、分批返回；事件缓存有界 2 万条。
- 默认不设事件上限；`DSH_LOAD_OPT_LAZY_MAX_EVENTS` 可设保护阈值，`DSH_LOAD_OPT_LAZY=0` 可关。
- 回退：原生缺失 / 后端不支持 / stat 异常 / 冷归档 / 任意异常 → 核心全量 `open`。
- 实测：45MB 默认堆 1643/20–39ms；320MB 默认堆 10602/512ms；800MB 8GB 堆 45147/144ms；800MB 默认 4GB 堆在 open 阶段 OOM（上游物化）。
- 原生窗口：320MB 尾 200 条 `readTail` 1042ms；`readWindowIndexed` 近尾 360ms、回退 1 万事件 456ms、回退 10 万事件 994ms、从头 3.8s。
- 构建：`native-src/`（Rust 1.100.1 GNU + rust-lld self-contained）。

### 与 dsh-lubric 对比
- lubric 0.1.0 旧提交：fast-open 仅 `sqliteReadWindow`，JSONL 下所有会话 `reading 'id'`（隔离实测 800MB/320MB/3.8MB 全部失败）。
- 最新 main `4d1a8af` 已修 JSONL `stat/open` header 解析，并新增 JSONL fast-open **全量读**分支；JSONL 无分段索引，懒加载仍仅 SQLite。
- 因此在同一 JSONL 压力集上 lubric 没有懒加载可比；本插件 JSONL 懒加载可用。

## SQLite 会话后端（0.3.6）

- DSH SQLite 持久化把库放在 `<root>/.segments/sessions.sqlite`，schema v3。
- 插件按 `session_events` 视图读取窗口：`SELECT seq,type,time,surface_op,source_seqs,ignorable,codec,data ... WHERE session_id=? AND seq>=? AND seq<?`。
- 原生还原事件：`data` 的 codec 0 为 JSON 文本、1 为 zstd 压缩 JSON；`surface_op`/`source_seqs` 还原为 `surfaceOp`/`sourceEventSeqs`，`ignorable=1` 还原为 `ignorable:true`。
- codec 254（冷归档）或库路径无法定位时返回错误，由插件回退核心读；不影响会话打开。
- 原生函数：`readWindowSqlite(dbPath, sessionId, from, count)`（rusqlite，bundled SQLite）。
