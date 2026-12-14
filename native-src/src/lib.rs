use napi::bindgen_prelude::*;
use napi_derive::napi;
use serde_json::Value;
use std::collections::hash_map::DefaultHasher;
use std::fs::{self, File};
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};

const ZSTD_MAGIC: u32 = 0xFD2FB528;
const UNKNOWN: u32 = u32::MAX;

fn read_exact_at(f: &mut File, p: u64, buf: &mut [u8]) -> std::result::Result<(), String> {
  f.seek(SeekFrom::Start(p)).map_err(|e| e.to_string())?;
  f.read_exact(buf).map_err(|e| e.to_string())
}

/// 扫描 zstd 帧边界（只读帧头/块头，不解压，不整文件读入内存）。
fn scan_frames_seek(path: &str) -> std::result::Result<Vec<(u64, u64)>, String> {
  let mut f = File::open(path).map_err(|e| format!("open: {e}"))?;
  let len = f.metadata().map_err(|e| e.to_string())?.len();
  let mut out = Vec::new();
  let mut p = 0u64;
  while p + 4 <= len {
    let mut magic_b = [0u8; 4];
    read_exact_at(&mut f, p, &mut magic_b)?;
    let magic = u32::from_le_bytes(magic_b);
    if magic & 0xFFFFFFF0 == 0x184D2A50 {
      if p + 8 > len { break; }
      let mut sz = [0u8; 4];
      read_exact_at(&mut f, p + 4, &mut sz)?;
      p += 8 + u32::from_le_bytes(sz) as u64;
      continue;
    }
    if magic != ZSTD_MAGIC { return Err(format!("bad frame magic at {p}")); }
    let start = p;
    p += 4;
    let mut fhd_b = [0u8; 1];
    read_exact_at(&mut f, p, &mut fhd_b)?;
    let fhd = fhd_b[0];
    p += 1;
    let fcs_flag = fhd >> 6;
    let single = (fhd >> 5) & 1;
    let checksum = (fhd >> 2) & 1;
    let dict_flag = fhd & 3;
    if single == 0 { p += 1; }
    p += match dict_flag { 0 => 0, 1 => 1, 2 => 2, _ => 4 };
    p += match fcs_flag {
      0 => if single == 1 { 1u64 } else { 0 },
      1 => 2,
      2 => 4,
      _ => 8,
    };
    loop {
      if p + 3 > len { return Err("truncated block header".into()); }
      let mut bh = [0u8; 3];
      read_exact_at(&mut f, p, &mut bh)?;
      p += 3;
      let b = (bh[0] as u32) | ((bh[1] as u32) << 8) | ((bh[2] as u32) << 16);
      let last = b & 1;
      let btype = (b >> 1) & 3;
      let bsize = (b >> 3) as u64;
      p += if btype == 1 { 1 } else { bsize };
      if p > len { return Err("truncated block".into()); }
      if last == 1 { break; }
    }
    if checksum == 1 { p += 4; }
    if p > len { return Err("truncated checksum".into()); }
    out.push((start, p));
  }
  Ok(out)
}

fn read_frame(path: &str, start: u64, end: u64) -> std::result::Result<Vec<u8>, String> {
  let mut f = File::open(path).map_err(|e| format!("open: {e}"))?;
  let n = (end - start) as usize;
  let mut buf = vec![0u8; n];
  read_exact_at(&mut f, start, &mut buf)?;
  Ok(buf)
}

fn count_lines(bytes: &[u8]) -> u32 {
  bytes.iter().filter(|b| **b == b'\n').count() as u32
}

fn cache_key(path: &str, len: u64, mtime_ms: u64) -> u64 {
  let mut h = DefaultHasher::new();
  path.hash(&mut h);
  len.hash(&mut h);
  mtime_ms.hash(&mut h);
  h.finish()
}

fn load_counts(cache_path: &str, n: usize) -> Vec<u32> {
  let mut unknown = vec![UNKNOWN; n];
  let Ok(mut f) = File::open(cache_path) else { return unknown };
  let mut head = [0u8; 8];
  if f.read_exact(&mut head).is_err() { return unknown; }
  if &head[0..4] != b"DLO1" { return unknown; }
  let stored_n = u32::from_le_bytes([head[4], head[5], head[6], head[7]]) as usize;
  if stored_n != n { return unknown; }
  let mut buf = vec![0u8; n * 4];
  if f.read_exact(&mut buf).is_err() { return unknown; }
  for i in 0..n {
    unknown[i] = u32::from_le_bytes([buf[i * 4], buf[i * 4 + 1], buf[i * 4 + 2], buf[i * 4 + 3]]);
  }
  unknown
}

fn save_counts(cache_path: &str, counts: &[u32]) {
  if let Some(dir) = std::path::Path::new(cache_path).parent() {
    let _ = fs::create_dir_all(dir);
  }
  let mut out = Vec::with_capacity(8 + counts.len() * 4);
  out.extend_from_slice(b"DLO1");
  out.extend_from_slice(&(counts.len() as u32).to_le_bytes());
  for c in counts { out.extend_from_slice(&c.to_le_bytes()); }
  if let Ok(mut f) = File::create(cache_path) { use std::io::Write; let _ = f.write_all(&out); }
}

fn parse_plain(plain: &[u8], skip_header: bool, base_event: u64, from: u64, count: u64) -> std::result::Result<Vec<Value>, String> {
  if count == 0 { return Ok(Vec::new()); }
  let mut out = Vec::with_capacity(count as usize);
  let mut start = 0usize;
  let mut line_no: u64 = 0;
  while start < plain.len() {
    let mut end = start;
    while end < plain.len() && plain[end] != b'\n' { end += 1; }
    let mut line_end = end;
    while line_end > start && plain[line_end - 1] == b'\r' { line_end -= 1; }
    let line = &plain[start..line_end];
    if !line.is_empty() {
      let header_line = skip_header && line_no == 0;
      if !header_line {
        let ev = base_event + line_no - if skip_header { 1 } else { 0 };
        if ev >= from && ev < from + count {
          let mut buf = line.to_vec();
          let value: Value = simd_json::serde::from_slice(&mut buf).map_err(|e| format!("simd-json at event {ev}: {e}"))?;
          out.push(value);
          if out.len() as u64 >= count { break; }
        }
      }
    }
    line_no += 1;
    start = if end < plain.len() { end + 1 } else { plain.len() };
  }
  Ok(out)
}

/// 读取 v4 JSONL 的事件窗口（流式解压；整文件顺序读，内存有界）。
#[napi]
pub fn read_window(path: String, from: u32, count: u32) -> Result<Value> {
  let file = fs::File::open(&path).map_err(|e| Error::from_reason(format!("open: {e}")))?;
  let dec = zstd::stream::read::Decoder::new(file).map_err(|e| Error::from_reason(format!("zstd: {e}")))?;
  let mut rdr = BufReader::with_capacity(1 << 20, dec);
  let mut line: Vec<u8> = Vec::with_capacity(4096);
  let mut event_index: u64 = 0;
  let mut out: Vec<Value> = Vec::with_capacity(count as usize);
  loop {
    line.clear();
    let n = rdr.read_until(b'\n', &mut line).map_err(|e| Error::from_reason(format!("read: {e}")))?;
    if n == 0 { break; }
    while matches!(line.last(), Some(b'\n') | Some(b'\r')) { line.pop(); }
    if line.is_empty() { continue; }
    if event_index >= 1 {
      let ev = event_index - 1;
      if ev >= from as u64 && ev < from as u64 + count as u64 {
        let mut buf = line.clone();
        let value: Value = simd_json::serde::from_slice(&mut buf)
          .map_err(|e| Error::from_reason(format!("simd-json at event {ev}: {e}")))?;
        out.push(value);
        if out.len() >= count as usize { break; }
      }
    }
    event_index += 1;
  }
  Ok(Value::Array(out))
}

/// 只读日志尾部 count 条事件：扫描帧边界，从最后一帧往前解压。
#[napi]
pub fn read_tail(path: String, count: u32) -> Result<Value> {
  let bytes = fs::read(&path).map_err(|e| Error::from_reason(format!("read: {e}")))?;
  let frames = scan_frames_seek(&path).map_err(Error::from_reason)?;
  if frames.is_empty() { return Ok(Value::Array(Vec::new())); }
  let want = count as usize;
  let mut plain: Vec<u8> = Vec::new();
  let mut first_taken = frames.len();
  for i in (0..frames.len()).rev() {
    let (s, e) = frames[i];
    let chunk = zstd::stream::decode_all(&bytes[s as usize..e as usize])
      .map_err(|e| Error::from_reason(format!("zstd frame {i}: {e}")))?;
    let mut merged = Vec::with_capacity(chunk.len() + plain.len());
    merged.extend_from_slice(&chunk);
    merged.extend_from_slice(&plain);
    plain = merged;
    first_taken = i;
    let lines = count_lines(&plain);
    if lines as usize >= want + 1 { break; }
  }
  let skip_header = first_taken == 0;
  let total_events = count_lines(&plain).saturating_sub(if skip_header { 1 } else { 0 });
  let start = total_events.saturating_sub(want as u32);
  let out = parse_plain(&plain, skip_header, 0, start as u64, want as u64).map_err(Error::from_reason)?;
  Ok(Value::Array(out))
}

/// 从尾部向前解压，直到覆盖 [from, from+count)：只解压需要的帧。
#[napi]
pub fn read_window_indexed(path: String, from: u32, total_events: u32, count: u32, _cache_dir: String) -> Result<Value> {
  let frames = scan_frames_seek(&path).map_err(Error::from_reason)?;
  let n = frames.len();
  if n == 0 { return Ok(Value::Array(Vec::new())); }
  let total_lines = total_events as u64 + 1;
  let mut chunks: Vec<Vec<u8>> = Vec::new();
  let mut acc: u64 = 0;
  let mut first = n;
  for i in (0..n).rev() {
    let (s, e) = frames[i];
    let compressed = read_frame(&path, s, e).map_err(Error::from_reason)?;
    let plain = zstd::stream::decode_all(&compressed[..])
      .map_err(|e| Error::from_reason(format!("zstd frame {i}: {e}")))?;
    acc += count_lines(&plain) as u64;
    chunks.push(plain);
    first = i;
    if total_lines.saturating_sub(acc) <= from as u64 { break; }
  }
  chunks.reverse();
  let mut plain: Vec<u8> = Vec::with_capacity(chunks.iter().map(|c| c.len()).sum());
  for c in chunks { plain.extend_from_slice(&c); }
  let skip_header = first == 0;
  let base_event: u64 = if skip_header { 0 } else { total_lines.saturating_sub(acc).saturating_sub(1) };
  let out = parse_plain(&plain, skip_header, base_event, from as u64, count as u64).map_err(Error::from_reason)?;
  Ok(Value::Array(out))
}

/// 顺序流式读取器：一次解压，分批返回事件（避免窗口反复从尾部解压）。
#[napi]
pub struct LineReader {
  rdr: BufReader<zstd::stream::read::Decoder<'static, BufReader<File>>>,
  first: bool,
  done: bool,
}

#[napi]
impl LineReader {
  #[napi(constructor)]
  pub fn new(path: String) -> Result<Self> {
    let f = File::open(&path).map_err(|e| Error::from_reason(format!("open: {e}")))?;
    let dec = zstd::stream::read::Decoder::new(f)
      .map_err(|e| Error::from_reason(format!("zstd: {e}")))?;
    Ok(Self { rdr: BufReader::with_capacity(1 << 20, dec), first: true, done: false })
  }

  #[napi]
  pub fn next_batch(&mut self, count: u32) -> Result<Value> {
    if self.done { return Ok(Value::Array(Vec::new())); }
    let mut out: Vec<Value> = Vec::with_capacity(count as usize);
    let mut line: Vec<u8> = Vec::with_capacity(4096);
    while (out.len() as u32) < count {
      line.clear();
      let n = self.rdr.read_until(b'\n', &mut line).map_err(|e| Error::from_reason(format!("read: {e}")))?;
      if n == 0 { self.done = true; break; }
      while matches!(line.last(), Some(b'\n') | Some(b'\r')) { line.pop(); }
      if line.is_empty() { continue; }
      if self.first { self.first = false; continue; }
      let mut buf = line.clone();
      let value: Value = simd_json::serde::from_slice(&mut buf)
        .map_err(|e| Error::from_reason(format!("simd-json: {e}")))?;
      out.push(value);
    }
    Ok(Value::Array(out))
  }
}


use rusqlite::{Connection, OpenFlags, types::ValueRef};

/// 读取 SQLite 会话后端的事件窗口（schema v3：session_events 视图）。
/// codec 0=JSON 文本，1=zstd 压缩 JSON，254=冷归档（不支持，返回错误由调用方回退）。
#[napi]
pub fn read_window_sqlite(db_path: String, session_id: String, from: u32, count: u32) -> Result<Value> {
  let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
    .map_err(|e| Error::from_reason(format!("open sqlite: {e}")))?;
  let mut stmt = conn.prepare(
    "SELECT seq, type, time, surface_op, source_seqs, ignorable, codec, data \
     FROM session_events WHERE session_id = ?1 AND seq >= ?2 AND seq < ?3 ORDER BY seq",
  ).map_err(|e| Error::from_reason(format!("prepare: {e}")))?;
  let mut rows = stmt.query(rusqlite::params![session_id, from as i64, (from as i64) + (count as i64)])
    .map_err(|e| Error::from_reason(format!("query: {e}")))?;
  let mut out: Vec<Value> = Vec::with_capacity(count as usize);
  while let Some(row) = rows.next().map_err(|e| Error::from_reason(format!("row: {e}")))? {
    let seq: i64 = row.get(0).map_err(|e| Error::from_reason(format!("seq: {e}")))?;
    let typ: String = row.get(1).map_err(|e| Error::from_reason(format!("type: {e}")))?;
    let time: i64 = row.get(2).map_err(|e| Error::from_reason(format!("time: {e}")))?;
    let surface: Option<String> = row.get(3).map_err(|e| Error::from_reason(format!("surface: {e}")))?;
    let sources: Option<String> = row.get(4).map_err(|e| Error::from_reason(format!("sources: {e}")))?;
    let ignorable: Option<i64> = row.get(5).map_err(|e| Error::from_reason(format!("ignorable: {e}")))?;
    let codec: i64 = row.get(6).map_err(|e| Error::from_reason(format!("codec: {e}")))?;
    if codec == 254 { return Err(Error::from_reason("cold archive event not supported")); }
    let data_ref = row.get_ref(7).map_err(|e| Error::from_reason(format!("data: {e}")))?;
    let text: String = match data_ref {
      ValueRef::Text(t) => String::from_utf8_lossy(t).into_owned(),
      ValueRef::Blob(b) => {
        let plain = zstd::stream::decode_all(b).map_err(|e| Error::from_reason(format!("zstd: {e}")))?;
        String::from_utf8(plain).map_err(|e| Error::from_reason(format!("utf8: {e}")))?
      }
      _ => return Err(Error::from_reason("unsupported data type")),
    };
    let mut buf = text.into_bytes();
    let data_val: Value = simd_json::serde::from_slice(&mut buf)
      .map_err(|e| Error::from_reason(format!("data json: {e}")))?;
    let mut obj = serde_json::Map::new();
    obj.insert("type".into(), Value::String(typ));
    obj.insert("seq".into(), Value::from(seq));
    obj.insert("time".into(), Value::from(time));
    if let Some(s) = surface {
      let v = if s.starts_with('{') { let mut b = s.into_bytes(); simd_json::serde::from_slice(&mut b).map_err(|e| Error::from_reason(format!("surface json: {e}")))? } else { Value::String(s) };
      obj.insert("surfaceOp".into(), v);
    }
    if let Some(s) = sources {
      let mut b = s.into_bytes();
      let v: Value = simd_json::serde::from_slice(&mut b).map_err(|e| Error::from_reason(format!("sources json: {e}")))?;
      obj.insert("sourceEventSeqs".into(), v);
    }
    if ignorable == Some(1) { obj.insert("ignorable".into(), Value::Bool(true)); }
    obj.insert("data".into(), data_val);
    out.push(Value::Object(obj));
  }
  Ok(Value::Array(out))
}
