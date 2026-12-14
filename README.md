# dsh-load-optimizer

DSH 会话加载优化插件：**按需加载超大会话**、**加速 turnOutline 折叠**、**优化聊天渲染**，并提供会话体检 / 归档 / 清理。适配 **DSH 0.3.0-rc.1**，全部改动在运行时完成，不修改 dsh 源码与磁盘格式。

- 最耗时的 zstd 解压与 JSON 解析由自研 **Rust 原生模块**（libzstd + simd-json）完成，JS 侧不使用 `JSON.parse`；
- 首屏只解尾部帧，滚动读取只解命中帧；
- 原生缺失、后端不支持或任何异常都会**自动回退核心全量读**，不会让会话打不开。

## 功能

### 1. 会话加载
- **按需加载**：只读打开会话时，首屏只预读末尾 200 条事件，其余按需读取。
- **帧内窗口读取**：从 zstd 尾部向前只解压覆盖目标窗口的帧。
- **顺序流式读取**：一次性解压、分批返回，避免重复解压；事件缓存有界（默认 2 万条）。
- **SQLite 会话后端**：识别 `.segments/sessions.sqlite`，按 `session_events` 视图读窗口；codec 0/1 由原生解析，冷归档（codec 254）自动回退核心读。
- **turnOutline 折叠加速**：把冷读时的 O(n²) 数组复制折叠改为 O(n)。
- **分片 materialize**：fork/seed 首次落盘按事件分块为多帧 zstd，避免超大单串。
- **大会话预热**：启动 15 秒后把最近的大会话文件分段读入系统文件缓存（只读，跟随 `DSH_HOME`）。

### 2. 聊天渲染
- 长对话省渲染（只作用于消息列表顶层，末尾 6 条保持可见，不对 `pre` 应用，保留原生滚动锚定）。
- 窗口隐藏不排帧、空闲降帧、媒体懒加载、视口外暂停静音视频。

### 3. 会话体检与清理
- 设置页「会话加载优化」：首屏条数、至少消息数、至少轮次、懒加载开关，以及会话体检/操作日志。
- 模型工具：
  - `load_optimizer_audit`：会话总数/占用/空会话/最大会话。
  - `load_optimizer_archive`：按天/大小归档旧大会话（移动到 `sessions-archive`，可恢复）。
  - `load_optimizer_cleanup`：空/损坏会话清理（默认 dryRun）。

## 兼容性

| 项 | 说明 |
|---|---|
| DSH | 0.3.0-rc.1（实测）；其它版本未验证 |
| 平台 | 按需加载原生模块为 **Windows x64**；其它平台会自动回退核心全量读 |
| 会话存储 | JSONL（默认）与 SQLite 后端均支持；SQLite 冷归档事件回退核心读 |
| 内存 | ≤320MB 会话默认堆可用；**>400MB 建议 8GB 堆**（`--max-old-space-size=8192`） |
| dsh-lubric | **不建议同装**：其 takeover 会接管持久化；最新版 JSONL 走全量读（非懒加载），大会话可能慢/OOM |
| dsh-large-proj-perf / dsh-perf-boost | 能力重叠；本插件已包含相应优化，避免重复加载 |

## 安装

前置：DSH 0.3.0-rc.1；Windows x64（按需加载原生模块）。

### 指令安装（推荐）

在可执行 `dsh` 的终端运行：

```bash
dsh plugin --profile <profile> add dsh-load-optimizer
```

- `<profile>` 换成目标 profile（如 `web`、`desktop`）；profile 不存在时会自动初始化。
- 命令会安装依赖，并**自动把 `dsh-load-optimizer` 加入该 profile 的 `dsh.profile.bundles`**。
- 升级：对同一 profile 再次执行该命令。

安装后重启对应 profile：

```bash
dsh web
```

桌面应用安装到 `desktop` profile 时，把上面的 `web` 换成 `desktop`，然后重启应用。

### 其它安装方式

- 界面：**插件 → 添加插件**，选择本插件目录。
- Agent：`plugin_manager` 的 `install_bundle`，`target` 传插件绝对目录。

### 安装后检查

插件目录需保留 `native/dsh_lazy_native.node`（Windows x64 原生模块）。缺失时自动回退核心全量读，功能仍可用但加载会变慢。

验证：

```bash
curl -X POST "http://127.0.0.1:<port>/dsh-load-optimizer/rpc" \
  -H "content-type: application/json" \
  -d '{"method":"load-optimizer/status","args":{}}'
```

`patches.lazyOpen` 为 `active` 表示按需加载已生效。

## 配置

### 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `DSH_LOAD_OPT_LAZY` | `1` | `0` 关闭按需加载 |
| `DSH_LOAD_OPT_LAZY_MIN` | `5000` | 小于该事件数不做按需加载 |
| `DSH_LOAD_OPT_LAZY_MAX_EVENTS` | 不限 | 超过该事件数回退全量读（保护小堆） |
| `DSH_LOAD_OPT_FASTFOLD` | `1` | `0` 关闭 turnOutline 折叠加速 |
| `DSH_LOAD_OPT_CHUNKED` | `1` | `0` 关闭分片 materialize |
| `DSH_PERF_MEMORY_BUDGET_BYTES` | `0` | 事件缓存字节预算（0 关闭；大会话开启可能增加开销） |
| `DSH_PERF_RENDER_TIMING` | `0` | 渲染/发送计时（诊断） |
| `DSH_PERF_MAX_INITIAL_MESSAGES` | `0` | 首屏消息上限（0 不限） |
| `DSH_PERF_MAX_PAGE_BYTES` | `0` | 单页字节上限（0 不限） |

窗口相关参数保存在浏览器 `localStorage`，下次打开会话（或刷新页面）生效。

## 性能实测

环境：Windows、16GB 内存、DSH 0.3.0-rc.1、独立测试 home；压力集**2109 个会话 / 23.14GB**（9 个 >300MB、5 个 >500MB、其余 3–50MB 波动）。会话冷读为进程内首次 `session/page`，热读为再次请求；单次测量，磁盘缓存会影响绝对值。

| 会话 | 堆 | 冷读 | 热读 |
|---|---|---|---|
| 45MB | 默认 4GB | 1643ms | 20–39ms |
| 320MB | 默认 4GB | 10602ms | 512ms |
| 800MB | 8GB | 45147ms | 144ms |
| 800MB | 默认 4GB | OOM（上游物化，需更大堆） | — |

原生窗口基准（320MB 会话）：
- 首屏尾部 200 条（`readTail`）：**1042ms**；
- 近尾部窗口：**360ms**；回退 1 万事件：**456ms**；回退 10 万事件：**994ms**；从头读取：3.8s。

> 800MB / 4GB 堆的 OOM 来自上游在 `open` 内把事件读入 JS，不是本插件解压导致；需要 `--max-old-space-size=8192`。完整测试数据见 `docs/STRESS-TEST.md`。

## 故障排查

| 现象 | 处理 |
|---|---|
| `reading 'id'` | 旧版 dsh-lubric 在 JSONL 下会触发（最新 main 已修）；停用 lubric。本插件不会走该路径 |
| 打开大会话 OOM | 用 `--max-old-space-size=8192` 启动；>400MB 会话建议 8GB 堆 |
| 按需加载未生效 | 查看 `patches.lazyOpen`；确认 `native/dsh_lazy_native.node` 存在且为 Windows x64；`DSH_LOAD_OPT_LAZY=0` 时不启用 |
| 归档后想恢复 | 把 `sessions-archive` 下的会话目录移回原工作区目录 |

## 开发与构建

- 原生模块源码：`native-src/`（Rust + libzstd + simd-json，Node-API）。
- 构建说明：`native-src/README.md`、`native-src/build.ps1`。
- 实现深挖：`docs/DETAIL.md`；压力测试：`docs/STRESS-TEST.md`；版本记录：`docs/CHANGELOG.md`。

## 许可与致谢

本插件 MIT。优化思路与部分代码来自（均为 MIT）：

- [dsh-large-proj-perf](https://github.com/orangeofcarl0-sys/dsh-large-proj-perf)：fastTurnOutline、chunkedMaterialize、memoryBudget、renderTiming、historyBudget、backfill。
- [dsh-perf-boost](https://github.com/AlLHHH/dsh-perf-boost)：客户端渲染优化（并修复其 issue #2/#3/#4/#5）。

原生依赖：libzstd（BSD-3-Clause）、simd-json（Apache-2.0/MIT）、napi-rs（MIT）。
