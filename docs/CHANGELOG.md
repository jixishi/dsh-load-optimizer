# 版本记录

## 0.3.6

- 支持 SQLite 会话后端：原生 readWindowSqlite 读取 session_events 视图，codec 0/1 解析、冷归档回退。
- 安装命令改为 dsh plugin --profile <profile> add dsh-load-optimizer。

## 0.3.5

- 原生模块新增 `LineReader`（顺序流式解压 + simd-json 分批返回）、`readWindowIndexed`（从尾部向前只解命中帧）。
- 事件缓存改为有界（默认 2 万条），顺序遍历不常驻全部事件。
- 实测：45MB 默认堆 1643/20ms；320MB 默认堆 10602/512ms；800MB 8GB 堆 45147/144ms；800MB 默认 4GB 堆打开阶段 OOM（上游物化）。
- 记录与 dsh-lubric 0.1.0 的隔离对比：其 fast-open 仅 SQLite，JSONL 下所有会话 `reading 'id'`，无法作为同集基准。

## 0.3.4

- 自研 Rust 原生模块（libzstd + simd-json，Node-API），替代 Node 内置 zstd 与 `JSON.parse`。
- `readTail` 只解尾部帧；`readWindow` 流式解压。
- header/eventCount 取自核心 `stat()`，修复 `reading 'id'`；异常回退核心全量读。

## 0.3.3

- 按需加载（特征检测 + 回退）：只增强 `sessionData.open` 只读路径。
- 原生缺失/非 JSONL/异常时回退全量读。

## 0.3.2

- 压力集实测（2109 会话 / 23.14GB）。
- `memoryBudget` 默认改为关闭（0），因 200 万事件会话逐事件估算开销过大。

## 0.3.1

- 移植 large-proj 其余非退役优化：memoryBudget、renderTiming、historyBudget、backfill、heap 告警。
- 修复 `historyBudget` 在 0.3.0 的 `signal` 透传与 `turnWindow.minMessages` 收敛问题。

## 0.3.0

- 合并 large-proj 的 fastTurnOutline、chunkedMaterialize、大会话预热。
- 合并 perf-boost 的客户端渲染优化，并修复其 issue #2/#3/#4/#5。
- 剔除 dsh-lubric 的 sessionPersistence/sessionData 接管。


