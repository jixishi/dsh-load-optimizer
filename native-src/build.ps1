$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$env:CARGO_HOME = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
$env:CC = if ($env:CC) { $env:CC } else { 'x86_64-w64-mingw32-gcc' }
$env:CXX = if ($env:CXX) { $env:CXX } else { 'x86_64-w64-mingw32-g++' }
$env:CC_x86_64_pc_windows_gnu = $env:CC
$env:CXX_x86_64_pc_windows_gnu = $env:CXX
$env:RUSTFLAGS = '-C linker=rust-lld -C link-self-contained=yes -L native=' + $PSScriptRoot
Push-Location $PSScriptRoot
try {
  if (-not (Test-Path 'libnode.a')) {
    & gendef (Get-Command node).Source
    & dlltool -d node.def -l libnode.a -D node.exe
  }
  & cargo build --release
  Copy-Item 'target\release\dsh_lazy_native.dll' (Join-Path $root 'native\dsh_lazy_native.node') -Force
} finally { Pop-Location }
