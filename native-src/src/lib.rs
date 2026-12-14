use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::fs::File;
use std::io::{BufRead, BufReader};

/// 读取 v4 JSONL(zstd 多帧) 会话的事件窗口：只返回 [from, from+count) 的事件。
/// zstd 解压由 libzstd(C) 完成，JSON 解析由 simd-json 完成；不经过 JS 的 JSON.parse。
#[napi]
pub fn read_window(path: String, from: u32, count: u32) -> Result<serde_json::Value> {
  let file = File::open(&path).map_err(|e| Error::from_reason(format!("open {}: {e}", path)))?;
  let dec = zstd::stream::read::Decoder::new(file)
    .map_err(|e| Error::from_reason(format!("zstd init: {e}")))?;
  let mut rdr = BufReader::with_capacity(1 << 20, dec);
  let mut line: Vec<u8> = Vec::with_capacity(4096);
  let mut event_index: u64 = 0;
  let mut out: Vec<serde_json::Value> = Vec::with_capacity(count as usize);
  loop {
    line.clear();
    let n = rdr.read_until(b'\n', &mut line).map_err(|e| Error::from_reason(format!("read: {e}")))?;
    if n == 0 { break; }
    while matches!(line.last(), Some(b'\n') | Some(b'\r')) { line.pop(); }
    if line.is_empty() { continue; }
    // 第 0 行是 header，不是事件：事件 i 对应日志第 i+1 行。
    if event_index >= 1 {
      let ev = event_index - 1;
      if ev >= from as u64 && ev < from as u64 + count as u64 {
        let mut buf = line.clone();
        let value: serde_json::Value = simd_json::serde::from_slice(&mut buf)
          .map_err(|e| Error::from_reason(format!("simd-json at event {ev}: {e}")))?;
        out.push(value);
        if out.len() >= count as usize { break; }
      }
    }
    event_index += 1;
  }
  Ok(serde_json::Value::Array(out))
}

