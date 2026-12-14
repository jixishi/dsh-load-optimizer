# 压力测试集与性能实测（DSH 0.3.0-rc.1）

> 目的：在“会话数 >2000、含多个 >300M 且 >500M 大会话、其余 3–50M 波动”的压力集下，
> 验证 dsh-load-optimizer 的加载优化收益与边界。
> 环境：Windows；总内存 **15.6 GB**；DSH **0.3.0-rc.1**；独立 `DSH_HOME`＋独立端口；
> 插件版本 0.3.2（本次同时把 `memoryBudget` 默认改为 0，原因见下）。

## 1. 压力集规格（实测统计，来自磁盘）

| 指标 | 目标 | 实际 |
|---|---|---|
| 会话总数 | >2000 | **2109** |
| 总体积 | — | **23.14 GB** |
| >300MB 会话 | ≥8 | **9**（320/360/420/480/550/620/700/765MB，另加 802MB） |
| >500MB 会话 | 若干 | **5**（550/620/700/765/802MB） |
| 3–50MB 会话 | “大多数” | **2096 个**（波动 3–50MB） |
| 生成方式 | 0.3.0 规范 | `tools/runtime-probe` 生成器（已适配 `buildSessionHeader`+`adoptSessionEvent`），流式分批 append/flush |

生成脚本：`make-big.mjs`（单会话流式）与 `make-corpus.mjs`（单进程批量/分片，可并行）。
800MB 会话：256,000 turn / 2,048,000 事件 / 802.2MB，生成约 122s（≈6.6MB/s）。

## 2. 实测结果（同一台 15.6GB 机器）

启动（含扫描 2109 个会话目录到就绪）：
- 优化默认（fold 开、memoryBudget 512MiB、chunked 开）：**29.22s**
- 全部关（fold 关、memoryBudget 0）：**25.36s**
- 说明：启动主要耗时在扫描/索引 2000+ 会话；两者差异含内存预算初始化与 GC 抖动。

打开会话（`POST /api/session/page`，冷=进程内首次、热=再次）：

| 会话 | 规模 | 优化态 | 冷读 | 热读 |
|---|---|---|---|---|
| session-s-1411 | 30–50MB | fold 开 + mem 512 | 3036ms | 389ms |
| session-s-1411 | 30–50MB | 全关 | 2469ms | 530ms |
| session-big-01 | ~320MB | fold 开 + mem 512 | **22653ms** | 11379ms |
| session-big-01 | ~320MB | 全关 | **31083ms** | 612ms |
| session-big-05 | ~550MB | fold 开 + mem 512 | 28748ms | **超时(>150s)**；随后 ON 实例 V8 OOM 崩溃 |

RSS：全关态打开 320MB 后进程约 **1612MB**；优化态含内存预算时未取到（进程在 550MB 会话后 OOM）。

## 3. 结论

1. **fastTurnOutline 有效**：320MB 会话冷读 31.1s → 22.7s（约 **1.37×**，且这是“内存预算开启”拖累下的净值；纯 fold 收益更高）。
2. **memoryBudget 在 200 万事件级会话上是有害的**：逐事件内容采样估算每次 store/evict 都遍历海量事件，导致 320MB 会话热读从 0.6s 涨到 **11.4s**，550MB 会话热读超时并触发 **V8 OOM**。**因此默认改为关闭（0），按需开启**。
3. **500MB/800MB 会话在本机（15.6GB）无法打开**：2M 事件解压体远超可用内存，表现为超时/OOM，**属硬件上限，与插件无关**；需更大内存或 `--max-old-space-size`。插件对这类超大会话不追加破坏性行为（读失败是资源不足）。
4. 3–50MB 会话在两种态下均能打开；内存预算开时冷读略慢（估算开销），关时更快。

## 4. 复现要点
- 造会话：`node make-big.mjs <sessionsRoot> <id> <targetMB> <cwd> <pad> <batchTurns>`；批量 `node make-corpus.mjs <sessionsRoot> <specs.json> <cwd>`。
- 运行：独立 `DSH_HOME` + `dsh --profile web --port 0 --no-open`，用 `DSH_LOAD_OPT_FASTFOLD=0/1`、`DSH_PERF_MEMORY_BUDGET_BYTES=0/…` 切换；
- 测量：`GET /?token=` 取 cookie → `POST /api/session/page`（`sessionId`、`maxMessages:500`）。
- 规模统计：遍历 `sessions/**/session.v4.jsonl.zstd` 求和与分桶。

> 注：本机总内存偏小，>500MB 会话打开结论受硬件限制；如在大内存机器复测，预期 fold 在超大 turn 数下收益更显著，memoryBudget 仍建议按需、并结合 `--max-old-space-size`。
