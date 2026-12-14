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

## v0.3.1 追加移植（非退役项全覆盖）与超大会话实测

移植模块（均来自 dsh-large-proj-perf，MIT）：`constants` `config` `context` `stats` `runtime` `dsh-root` `yield` `event-bytes` `cache-identity` `ws-timing` `memory-budget` `history-budget` `render-timing` `backfill`；统一由 `lib/load.js` 装配。

### 逐项状态（0.3.0-rc.1，实测 `load-optimizer/status`）
| 优化 | 默认 | 实测状态 |
|---|---|---|
| fastTurnOutline | 开 | active |
| chunkedMaterialize | 开 | active |
| memoryBudget | 开 512MiB | active（cachedEvents/estimatedBytes 有值，如 3640 事件≈22.6MB） |
| renderTiming | 关 | 开启后 active，`render.pages` 计数（实测 11） |
| historyBudget | 关 | 开启后 active；m60 页字节 1.73MB→1.35MB（≤1.5MB 上限） |
| backfill | 关 | 已移植，默认不跑（重活） |
| heap 告警 | 常开 | 启动日志打印 heap 上限 |
| zeroCopyFork / coldWriteBack | — | 0.3 已原生，不移植 |

### 超大会话（按 large-proj 规范用 tools/runtime-probe/make-session-cli.mjs 生成，已适配 0.3.0 的 `buildSessionHeader`+`adoptSessionEvent`）
| id | 规模 | 文件 |
|---|---|---|
| session-probe-long | 240000 事件 / 30000 turn | 18.08MB |
| session-probe-mid | 80000 事件 / 10000 turn | 6.04MB |
| session-probe-heavy | 300 turn / 620 tool 调用 | 4.18MB |
| session-probe-md | 300 turn（markdown） | 0.02MB |

### fastTurnOutline A/B（同环境，冷读首次）
- session-probe-long（30k turn）：fold 关 2351ms → 开 1275–1548ms（约 1.6–1.8×；单次 381ms 属磁盘缓存偶然，按多档给区间）。
- session-probe-mid（10k turn）：fold 关 899ms → 开约 399–461ms。

### 0.3.0 适配修复
- `history-budget.js`：字节收缩二次调用透传 `signal`（否则 `throwIfAborted`）；下调 `maxMessages` 时同步收敛 `turnWindow.minMessages`（否则 bad-request）。
- 装配方式：改为在 apply 时直接安装（若经 `ctx.inject` 延迟装配，fold 会在首个会话读取之后才生效，导致冷读仍走 O(n²)）。

## v0.3.3 按需加载（lib/lazy-open.js）

目标：在当前平台让 lubric 的 fast-open 按需加载可用，并修 `reading 'id'`。

- 仅接管 `sessionData.open(id,{mode:'read'})`；写打开与所有异常都回退 `originalOpen`。
- `stat = await sessionPersistence.stat(id)` 提供 `header/eventCount/sizeBytes/location`；`log = {header, inheritedEventCount, events: LazyEvents}`，header 直接来自 stat（不再由原生扁平 header 误解析），根除 `reading 'id'`。
- `LazyEvents`：`length=eventCount`，下标/`slice`/迭代按窗口补读；窗口函数 `native.readWindow('jsonl',target,id,from,to)` 或 `native.sqliteReadWindow(...)`。
- 特征检测：原生可加载、`readWindow` 存在、`stat` 字段合法、文件 ≤ `maxBytes`（默认 96MB）且事件 ≥ `minEvents`（默认 5000）才启用；否则/异常→回退。
- 状态：`patches.lazyOpen = active|off|unavailable|inactive|error`。
- 实测（压力集）：45MB 会话冷 1634ms/热 22ms；320MB 会话走阈值回退，冷 11522ms/热 104ms，记录 200，无 `reading 'id'`、无 OOM。
- 已知边界：JSONL 原生 `read_window` 目前是“全量解压后切窗”，所以超大文件阈值必须回退；要支持 >96MB 需改用帧索引只解命中帧（后续）。

## v0.3.4 自研 Rust 原生模块（替代 Node 内置 zstd/JSON.parse）

- 源码：`native-src/`（Cargo crate，Node-API）；产物：`native/dsh_lazy_native.node`（约 3.5MB）。
- 依赖：`zstd`（libzstd C）、`simd-json`（Rust SIMD）、`napi`/`napi-derive`；不使用 Node 的 `zlib.zstd*` 或 `JSON.parse`。
- 接口：
  - `readWindow(path, from, count)`：逐行流式解压，只 simd-json 解析 [from,from+count) 的事件；
  - `readTail(path, count)`：扫描 zstd 帧边界（不整解压），从末尾帧往前解压，返回尾部 count 条事件。
- 插件侧 `lib/lazy-open.js`：首屏用 `readTail` 预读末尾 200 条；其它窗口用 `readWindow`；事件数组为 `LazyEvents` 代理。
- 回退：原生缺失 / 非 JSONL / `stat` 异常 / 事件数 > `DSH_LOAD_OPT_LAZY_MAX_EVENTS`（默认 200000）/ 任意异常 → 核心全量 `open`。
- 实测：320MB 会话 `readTail` 取尾 200 条 1042ms；45MB 会话懒加载冷 1643ms/热 39ms；320MB 超阈值回退冷 10234ms/热 21ms（无崩溃）。
- 构建：`native-src/README.md` 与 `native-src/build.ps1`（Rust 1.100.1 GNU + w64devkit + rust-lld self-contained）。

## v0.3.5 原生实现现状（以此为准）

- `readTail(path,count)`：扫帧边界，只解尾部帧。
- `readWindowIndexed(path,from,total,count)`：从尾部向前解压，直到覆盖 `from`；仅解命中帧。
- `LineReader(path).nextBatch(n)`：顺序流式解压+simd-json 解析，分批返回；JS 侧迭代走它。
- 缓存有界 2 万条；顺序遍历不缓存全量事件。
- 实测：45MB 默认堆 1643/20ms；320MB 默认堆 10602/512ms；800MB 8GB 堆 45147/144ms；800MB 默认堆 OOM（上游物化）。
- lubric 0.1.0 fast-open 仅 SQLite（L147/344/369），JSONL 不可用，无法作为同集对比基准。

隔离实测（仅 base+web-app+lubric）：800MB/320MB/3.8MB 全部 43–136ms 失败 `reading 'id'`；lubric fast-open 在 JSONL 下不可用。

## SQLite 会话后端（0.3.6）

- DSH SQLite 持久化把库放在 `<root>/.segments/sessions.sqlite`，schema v3。
- 插件按 `session_events` 视图读取窗口：`SELECT seq,type,time,surface_op,source_seqs,ignorable,codec,data ... WHERE session_id=? AND seq>=? AND seq<?`。
- 原生还原事件：`data` 的 codec 0 为 JSON 文本、1 为 zstd 压缩 JSON；`surface_op`/`source_seqs` 还原为 `surfaceOp`/`sourceEventSeqs`，`ignorable=1` 还原为 `ignorable:true`。
- codec 254（冷归档）或库路径无法定位时返回错误，由插件回退核心读；不影响会话打开。
- 原生函数：`readWindowSqlite(dbPath, sessionId, from, count)`（rusqlite，bundled SQLite）。
