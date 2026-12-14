# 构建说明见 README.md；产物复制到 ..\native\dsh_lazy_native.node
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$env:PATH = 'D:\rust\tc\bin;D:\w64devkit\bin;' + $env:PATH
$env:CARGO_HOME = 'D:\rust\cargo'
$env:CC = 'D:\w64devkit\bin\x86_64-w64-mingw32-gcc.exe'
$env:CXX = 'D:\w64devkit\bin\x86_64-w64-mingw32-g++.exe'
$env:CC_x86_64_pc_windows_gnu = $env:CC
$env:CXX_x86_64_pc_windows_gnu = $env:CXX
Push-Location $PSScriptRoot
try {
  if (-not (Test-Path 'libnode.a')) {
    & gendef.exe (Get-Command node).Source
    & dlltool.exe -d node.def -l libnode.a -D node.exe
  }
  & cargo.exe build --release
  Copy-Item 'target\release\dsh_lazy_native.dll' (Join-Path $root 'native\dsh_lazy_native.node') -Force
} finally { Pop-Location }
