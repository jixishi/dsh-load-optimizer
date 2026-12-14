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

## v0.3.0 合并内容（适配 DSH 0.3.0-rc.1）

在原有「会话体检/归档/清理 + 窗口/懒加载」之上，合并当前版本可用的加载与渲染优化：

- **加载优化**（参考 dsh-large-proj-perf 思路，替代 dsh-lubric 的破坏性接管）：
  - `fastTurnOutline` 折叠加速：把 turnOutline 冷读的 O(n²) 数组复制折叠改为 O(n)，带“等价性探针”，上游语义不符自动跳过。
  - 分片 materialize：fork/seed 首次落盘按事件分块为多帧 zstd，避免超大单串 / RangeError。
  - 大会话预热：启动 15s 后把最近的大会话文件分段读入系统文件缓存（**跟随 DSH_HOME**、只读、可中断）。
- **渲染优化**（合并 dsh-perf-boost 的有效项，并修复其 issue）：
  - 长对话省渲染（修复 #2 占位高周期重算漂移、#3 `pre` 导致工具卡空白、#4 切会话停在最新上方）：只作用于消息列表顶层项、末尾 6 条保持可见、**不对 `pre` 应用 content-visibility**、**保留原生滚动锚定**、只在挂载/切会话时启用一次（不周期重算）。
  - 窗口隐藏不排帧、空闲降帧、媒体懒加载、视口外暂停静音视频。
  - 设置页开关圆点 `corner-shape: round`、配色跟随宿主主题变量（修复 #5）。
- **已剔除**：dsh-lubric 的 `sessionPersistence`/`sessionData` 接管——在 0.3.0-rc.1 + 默认 JSONL 后端下其 `stat/header` 形状错位，会导致大会话历史加载失败（实测 `reading 'id'`）。

加载补丁均带源码签名校验与失败回退；不修改 dsh 源码、不改磁盘格式。代码来源（MIT）：`dsh-large-proj-perf`、`dsh-perf-boost`，归属见 `docs/DETAIL.md`。

## v0.3.1 扩展：其余非退役优化全部合入

除 0.3.0-rc.1 已原生吸收的两项（`zeroCopyFork`、`coldWriteBack`，不再移植）外，large-proj 其余优化均已合入并实测：

| 优化 | 默认 | 说明 |
|---|---|---|
| fastTurnOutline 折叠加速 | 开 | 冷读 O(n²)→O(n)，实测 30k turn 会话 2351ms→约 1275–1548ms（约 1.6–1.8×） |
| chunkedMaterialize 分片落盘 | 开 | 多帧 zstd，消除超大单串 |
| memoryBudget 事件缓存字节预算 | 关（0，按需开启） | 给按条数限容的缓存补字节维度；**压力测试显示在 200 万事件会话上逐事件估算开销过大、易 OOM，故默认关**，需要时设 `DSH_PERF_MEMORY_BUDGET_BYTES=536870912` |
| renderTiming 渲染/发送计时 | 关 | 诊断用；开启后 `render.pages` 计数 |
| historyBudget 首屏/单页预算 | 关 | 只改请求 `maxMessages`（并同步收敛 `turnWindow.minMessages`）；单页字节超限按比例下调 |
| backfill 冷会话补行 | 关 | 启动后补跑投影缓存（重活，默认关） |
| heap 上限告警 | 常开 | 启动期检查 V8 heap 上限 |

以上均可用环境变量 `DSH_PERF_*`（如 `DSH_PERF_MEMORY_BUDGET_BYTES=0` 关闭内存预算、`DSH_PERF_RENDER_TIMING=1`、`DSH_PERF_MAX_INITIAL_MESSAGES`、`DSH_PERF_MAX_PAGE_BYTES`）或宿主 settings 调整。

**0.3.0 适配修复**：`historyBudget` 原实现在 0.3.0 上二次分页漏传 `signal`（触发 `throwIfAborted`）且会把 `maxMessages` 降到 `minMessages` 之下（bad-request）——已修正为透传 `signal` 并同步收敛 `turnWindow.minMessages`。

## v0.3.3 按需加载（特征检测 + 回退）

把 dsh-lubric 的 fast-open「按需加载」思路在当前平台（Windows / 0.3.0-rc.1 / 默认 JSONL）跑通，并修掉此前 `reading 'id'` 根因：

- 只增强 `sessionData.open` 的**只读**路径：首屏预读末尾窗口，事件按需读窗口；写路径及其它情况原样走核心。
- **header / eventCount / location 取自核心 `sessionPersistence.stat()`**——lubric 的 backend 把原生 JSONL 的扁平 header 误当 `{header,...}` 解析，导致 header 为 undefined → `reading 'id'`；本实现不再走该路径。
- 窗口读取走后端无关的原生 `readWindow(backend,target,id,from,to)`：JSONL 的事件下标已在原生侧剔除 header；SQLite 走 `sqliteReadWindow`。原生模块由本插件自建（Rust + libzstd + simd-json，`native/dsh_lazy_native.node`；源码与构建脚本在 `native-src/`），**不使用 Node 内置 zstd，也不在 JS 侧 `JSON.parse`**。
- **特征检测 + 回退**：原生缺失、后端不支持、`stat` 形状异常、文件超过阈值（默认 96MB；JSONL 原生窗口会全量解压，过大易 OOM）→ 回退核心全量读；异常只降级一次并锁定，绝不返回残缺 log。
- 实测：45MB 会话冷读 1634ms/热 22ms（全量 2469–3036ms/389–530ms）；320MB 会话按阈值回退，冷 11522ms/热 104ms，记录正确、无 `reading 'id'`、无 OOM。
- 开关：`DSH_LOAD_OPT_LAZY=0` 关闭；`DSH_LOAD_OPT_LAZY_MAX_MB` 调阈值；状态见 `load-optimizer/status` 的 `patches.lazyOpen`。

## v0.3.4 原生按需加载（Rust + libzstd + simd-json）

把最耗时的两步从 Node 内置移到自研 Rust 原生模块（Node-API）：

- **zstd 多帧解压**：zstd crate（libzstd C，多线程构建）。
- **JSON 解析**：simd-json（Rust SIMD），原生直接返回 JS 对象数组；JS 侧不再调用 `JSON.parse`。
- **首屏只解尾部帧**：`readTail(path,count)` 先扫描 zstd 帧边界，再从最后一帧往前解压，只取末尾窗口——不再整文件解压。
- **特征检测 + 回退**：原生缺失、非 JSONL、`stat` 形状异常、事件数超过阈值（默认 20 万事件）或任意异常 → 回退核心全量读；绝不返回残缺 log。

实测（压力集，fold 开、memoryBudget 关）：

| 会话 | 路径 | 冷读 | 热读 |
|---|---|---|---|
| 45MB（<20 万事件） | 原生懒加载（readTail） | 1643ms | 39ms |
| 320MB（>20 万事件） | 阈值回退核心全量 | 10234ms | 21ms |
| 320MB（原生 `readTail` 单独基准） | 只解尾部帧 | **1042ms**（取尾部 200 条） | — |

> 320MB 全量懒加载仍会触发上游对事件的全量迭代/缓存，故阈值回退；如需支持更大会话，应配合帧索引与上游迭代规避（后续）。

## v0.3.5 当前实现与实测（以此节为准，取代上文旧阈值）

- 原生模块（`native/dsh_lazy_native.node`，Rust）：`readTail` 只解尾部帧；`readWindowIndexed` 从尾部向前解压到所需位置；`LineReader` 顺序流式读取（一次解压、分批返回，避免窗口反复解压）。
- 事件缓存有界（默认 2 万条），顺序遍历不常驻全部事件；header/eventCount 取核心 `stat()`（修 `reading 'id'`）。
- JS 侧不使用 Node 内置 zstd / `JSON.parse`；原生缺失或异常回退核心全量读。

实测（压力集，fold 开、memoryBudget 关）：
| 会话 | 堆 | 冷读 | 热读 |
|---|---|---|---|
| 45MB | 默认 4GB | 1643ms | 20–39ms |
| 320MB | 默认 4GB | 10602ms | 512ms |
| 320MB | 8GB | 11659ms | 512ms |
| 800MB | 8GB | 45147ms | 144ms |
| 800MB | 默认 4GB | OOM（打开阶段，上游物化） | — |

原生窗口基准（320MB，`readWindowIndexed`）：近尾部 360ms、回退 1 万事件 456ms、回退 10 万事件 994ms、从头 3.8s（`readTail` 尾部 200 条 1042ms）。

**默认堆限制**：700M+ 会话在 4GB 堆下仍会在 open 内 OOM（上游会把事件读入 JS），需 `--max-old-space-size=8192`。

**与 lubric 对比**：lubric 0.1.0 的 fast-open 仍只用 `sqliteReadWindow`（`lib/fast-open.js:147/344/369`），默认 JSONL 后端下无法加载这些大会话（实测 `gateway/internal: Cannot read properties of undefined (reading 'id')`）。因此在同一 JSONL 压力集上不存在可比的 lubric 加载速度；本插件可正常打开（需上述堆条件）。

**lubric 隔离实测**：profile 只保留 `dsh-base + dsh-web-app + dsh-lubric`（无任何其他第三方插件），800MB / 320MB / 3.8MB 会话**全部**在 43–136ms 内返回 `gateway/internal: Cannot read properties of undefined (reading 'id')`；即 lubric 0.1.0 的 takeover 在 JSONL 下对所有会话建档失败，不存在可比的加载速度。
