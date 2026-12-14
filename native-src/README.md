# dsh_lazy_native（Rust 原生模块）

用途：为 `dsh-load-optimizer` 的按需加载提供**高性能底层**，替代 Node 内置的 zstd 与 `JSON.parse`：

- zstd 多帧解压：`zstd` crate（libzstd C，多线程构建）。
- 行 JSON 解析：`simd-json`（Rust SIMD），直接经 Node-API 返回 JS 对象数组。
- `readWindow(path, from, count)`：读取事件窗口（逐行流式解压，只解析窗口）。
- `readTail(path, count)`：扫描 zstd 帧边界，从末尾帧解压，**只解尾部窗口**（首屏用）。

## 构建环境（Windows x64 GNU）

- Rust 1.100.1 `x86_64-pc-windows-gnu`（示例安装在 `D:\rust\tc`，不装 C 盘）
- MinGW-w64（示例 `D:\w64devkit`，提供 `gendef/dlltool/gcc`）
- 宿主 Node/Electron 的导入库：

```powershell
$env:PATH='D:\rust\tc\bin;D:\w64devkit\bin;'+$env:PATH
cd native-src
gendef (Get-Command node).Source          # 生成 node.def
dlltool -d node.def -l libnode.a -D node.exe
cargo build --release
Copy-Item target\release\dsh_lazy_native.dll ..\native\dsh_lazy_native.node -Force
```

`.cargo/config.toml` 使用 `rust-lld` + `link-self-contained=yes` 与 `-L native=<libnode.a 目录>`；若宿主是 Electron，也可用宿主 exe 生成导入库（DLL 名与宿主一致）。

## 许可

- 本 crate：MIT
- libzstd：BSD-3-Clause
- simd-json：Apache-2.0 / MIT
- napi-rs：MIT
