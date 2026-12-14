# dsh_lazy_native（Rust 原生模块）

为 `dsh-load-optimizer` 的按需加载提供高性能底层，替代 Node 内置的 zstd 与 `JSON.parse`：

- zstd 多帧解压：`zstd` crate（libzstd C）。
- 行 JSON 解析：`simd-json`（Rust SIMD），经 Node-API 直接返回 JS 对象数组。
- `readWindow(path, from, count)`：读取事件窗口。
- `readTail(path, count)`：扫描帧边界，只解尾部窗口。
- `readWindowIndexed(path, from, total, count)`：从尾部向前只解命中帧。
- `LineReader(path).nextBatch(n)`：顺序流式解压、分批返回。

## 构建环境（Windows x64 GNU）

- Rust 1.100.1 `x86_64-pc-windows-gnu`
- MinGW-w64（提供 `gendef`、`dlltool`、`gcc`）
- 保证 `cargo`、`rustc`、`gendef`、`dlltool`、`x86_64-w64-mingw32-gcc` 在 `PATH` 中；也可用 `CC` / `CXX` 指定编译器。

```powershell
cd native-src
./build.ps1
```

构建产物会复制到 `../native/dsh_lazy_native.node`。

## 许可

- 本 crate：MIT
- libzstd：BSD-3-Clause
- simd-json：Apache-2.0 / MIT
- napi-rs：MIT
