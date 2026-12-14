/**
 * 按需加载（特征检测 + 回退）——最耗时操作在自研 Rust 原生模块。
 *
 * - zstd：libzstd（C，zstd crate）；
 * - JSON：simd-json（Rust SIMD），原生直接返回 JS 对象，不用 JS `JSON.parse`；
 * - 首屏：readTail 只解尾部帧；
 * - 顺序遍历：原生 LineReader 一次解压、分批返回（避免窗口反复解压）；
 * - 随机访问：readWindowIndexed 从尾部向前只解到所需位置；
 * - 事件缓存有界（默认 2 万条），避免超大会话把 200 万对象常驻内存。
 *
 * header/eventCount/location 取核心 persistence.stat()（修 `reading 'id'`）；
 * 原生缺失/非 JSONL/异常 → 回退核心全量读。
 */
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { existsSync, statSync } from 'node:fs'

let nativeLoaded = false
let nativeMod = null
function loadNative() {
  if (nativeLoaded) return nativeMod
  nativeLoaded = true
  try { nativeMod = createRequire(import.meta.url)('../native/dsh_lazy_native.node') } catch { nativeMod = null }
  return nativeMod
}
function nativeReady(n) { return n !== null && n !== undefined && typeof n.readWindow === 'function' }

const moduleCache = new Map()
function resolveDshPackage(name) {
  if (moduleCache.has(name)) return moduleCache.get(name)
  const anchors = [import.meta.url, process.argv[1], join(process.cwd(), 'index.js')]
  const errors = []
  for (const anchor of anchors) {
    if (typeof anchor !== 'string' || anchor.length === 0) continue
    try { const resolved = createRequire(anchor).resolve(name); moduleCache.set(name, resolved); return resolved }
    catch (error) { errors.push(String(error?.message ?? error)) }
  }
  throw new Error('cannot resolve ' + name + ': ' + errors.join(' | '))
}
const loads = new Map()
function loadDshModule(name) {
  if (!loads.has(name)) loads.set(name, import(pathToFileURL(resolveDshPackage(name)).href))
  return loads.get(name)
}

const CACHE_LIMIT = 20000

function findSqliteDb(target) {
  const candidates = []
  if (typeof target === 'string' && target.length > 0) {
    if (/\.(sqlite|db)$/i.test(target)) candidates.push(target)
    else {
      candidates.push(join(target, '.segments', 'sessions.sqlite'))
      let dir = target
      for (let i = 0; i < 5; i++) {
        dir = dirname(dir)
        candidates.push(join(dir, '.segments', 'sessions.sqlite'))
      }
    }
  }
  const home = globalThis.process?.env?.DSH_HOME
  if (typeof home === 'string' && home.length > 0) candidates.push(join(home, 'sessions', '.segments', 'sessions.sqlite'))
  for (const candidate of candidates) {
    try { if (existsSync(candidate) && statSync(candidate).isFile()) return candidate } catch { /* ignore */ }
  }
  return null
}

class LazyEvents {
  constructor(total, readWindow, makeReader) {
    this.count = total
    this.readWindow = readWindow
    this.makeReader = makeReader
    this.cache = new Map()
    this.reader = null
    this.done = false
    this.nextIndex = 0
    this.pending = []
    this.pendingStart = 0
  }
  putCache(key, value) {
    this.cache.set(key, value)
    if (this.cache.size > CACHE_LIMIT) {
      const first = this.cache.keys().next().value
      if (first !== undefined) this.cache.delete(first)
    }
  }
  seed(base, events) { for (let i = 0; i < events.length; i++) this.putCache(base + i, events[i]) }
  ensureReader() {
    if (this.reader === null && typeof this.makeReader === 'function') {
      try { this.reader = this.makeReader() } catch { this.reader = null }
    }
    return this.reader
  }
  pull() {
    if (this.done) return false
    const from = this.nextIndex
    const reader = this.ensureReader()
    let batch
    try { batch = reader ? reader.nextBatch(2000) : this.readWindow(from, from + 2000) }
    catch { this.done = true; return false }
    if (!batch || batch.length === 0) { this.done = true; return false }
    this.pending = batch
    this.pendingStart = from
    this.nextIndex = from + batch.length
    return true
  }
  at(index) {
    if (typeof index !== 'number' || index < 0 || index >= this.count) return undefined
    if (this.cache.has(index)) return this.cache.get(index)
    // 顺序前进：走流式 Reader（不缓存，内存有界）
    if (index >= this.nextIndex) {
      while (index >= this.nextIndex) { if (!this.pull()) break }
    }
    if (index >= this.pendingStart && index < this.pendingStart + this.pending.length) return this.pending[index - this.pendingStart]
    // 回退/随机：只解到所需位置
    this.load(Math.max(0, index - 250), Math.min(this.count, index + 250))
    return this.cache.get(index)
  }
  load(from, to) {
    if (to <= from || from >= this.count) return
    const events = this.readWindow(from, Math.min(to, this.count))
    for (let i = 0; i < events.length; i++) this.putCache(from + i, events[i])
  }
  slice(from = 0, to = this.count) {
    const out = []
    for (let i = from; i < to && i < this.count; i++) {
      const v = this.at(i)
      if (v !== undefined) out.push(v)
    }
    return out
  }
  *[Symbol.iterator]() {
    // 顺序遍历走原生 Reader，不把全部事件留在缓存里
    const reader = this.ensureReader()
    if (reader) {
      while (!this.done) {
        let batch
        try { batch = reader.nextBatch(2000) } catch { this.done = true; break }
        if (!batch || batch.length === 0) { this.done = true; break }
        for (const e of batch) yield e
      }
      return
    }
    for (let i = 0; i < this.count; i++) yield this.at(i)
  }
  push(event) { this.putCache(this.count, event); this.count += 1 }
  toArray() { return [...this] }
  proxy() {
    const lazy = this
    return new Proxy(lazy, {
      get(target, prop, receiver) {
        if (prop === 'slice') return (from, to) => target.slice(from, to)
        if (prop === 'push') return (event) => target.push(event)
        if (prop === 'length') return target.count
        if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop)) return target.at(Number(prop))
        return Reflect.get(target, prop, receiver)
      },
    })
  }
}

export async function installLazyOpen(ctx, options = {}) {
  if (options.lazy === false) return { status: 'off' }
  const native = loadNative()
  if (!nativeReady(native)) return { status: 'unavailable', reason: 'native addon not loadable' }
  const service = ctx.get('sessionData')
  const persistence = ctx.get('sessionPersistence')
  if (service === undefined || typeof service.open !== 'function' || persistence === undefined) {
    return { status: 'inactive', reason: 'sessionData/sessionPersistence unavailable' }
  }
  if (service.open.__dloLazy === true) return { status: 'active', reason: 'already' }

  let mods
  try {
    const [sessionData, session] = await Promise.all([
      loadDshModule('@deepseek-ai/dsh-session-data'),
      loadDshModule('@deepseek-ai/dsh-session'),
    ])
    mods = { ReadonlyArraySessionData: sessionData.ReadonlyArraySessionData, interruptedTurnClosers: session.interruptedTurnClosers }
  } catch (error) {
    return { status: 'unavailable', reason: 'dsh modules: ' + String(error?.message ?? error) }
  }
  if (typeof mods.ReadonlyArraySessionData !== 'function') return { status: 'inactive', reason: 'ReadonlyArraySessionData missing' }

  const minEvents = Number.isFinite(options.minEvents) ? options.minEvents : 5000
  const maxEvents = Number.isFinite(options.maxEvents) ? options.maxEvents : Number.MAX_SAFE_INTEGER
  const dbg = (m) => { if (typeof globalThis !== 'undefined' && globalThis.process && globalThis.process.env && globalThis.process.env.DSH_LOAD_OPT_DEBUG === '1') { try { const u = globalThis.process.memoryUsage(); console.log('[dlo] ' + m + ' heapMB=' + Math.round(u.heapUsed / 1048576) + ' rssMB=' + Math.round(u.rss / 1048576)) } catch { /* ignore */ } } }
  const originalOpen = service.open.bind(service)
  let degraded = false

  service.open = async function open(id, opts) {
    if (opts?.mode !== 'read' || degraded) return originalOpen(id, opts)
    try {
      const stat = await persistence.stat?.(id); dbg('stat ' + id)
      if (stat === undefined || stat === null || stat.header === undefined) return originalOpen(id, opts)
      const total = stat.eventCount
      if (!Number.isSafeInteger(total) || total < minEvents || total > maxEvents) return originalOpen(id, opts)
      const target = stat.location?.path
      const isJsonl = typeof target === 'string' && target.includes('.jsonl')
      const dbPath = isJsonl ? null : findSqliteDb(target)
      if (!isJsonl && (dbPath === null || typeof native.readWindowSqlite !== 'function')) return originalOpen(id, opts)

      const cacheDir = (typeof globalThis !== 'undefined' && globalThis.process && globalThis.process.env && globalThis.process.env.DSH_HOME)
        ? String(globalThis.process.env.DSH_HOME) + '/cache/load-optimizer/frames' : ''
      const readWindow = isJsonl
        ? (from, to) => {
            const span = to - from
            if (typeof native.readWindowIndexed === 'function') return native.readWindowIndexed(target, from, total, span, cacheDir)
            return native.readWindow(target, from, span)
          }
        : (from, to) => native.readWindowSqlite(dbPath, id, from, to - from)
      const makeReader = isJsonl && typeof native.LineReader === 'function' ? () => new native.LineReader(target) : null
      const readTail = isJsonl
        ? (typeof native.readTail === 'function'
            ? (count) => native.readTail(target, count)
            : (count) => readWindow(total - count, total))
        : (count) => readWindow(Math.max(0, total - count), total)

      const lazy = new LazyEvents(total, readWindow, makeReader)
      const windowSize = Math.min(total, 200)
      if (windowSize > 0) {
        const tail = readTail(windowSize)
        lazy.seed(total - tail.length, tail)
      }
      dbg('before-data ' + id)
      const log = {
        header: structuredClone(stat.header),
        inheritedEventCount: stat.inheritedEventCount ?? 0,
        events: lazy.proxy(),
      }
      const data = new mods.ReadonlyArraySessionData(log, service); dbg('after-data ' + id)
      try {
        const cache = ctx.get('sessionProjectionCache')
        const rows = cache?.checkpointRowsFor?.(data) ?? {}
        if (typeof service.states?.restoreFromCheckpoint === 'function') service.states.restoreFromCheckpoint(data, rows); dbg('after-restore ' + id)
      } catch { /* 缓存行不可用不影响读取 */ }
      dbg('return ' + id)
      return data
    } catch (error) {
      degraded = true
      try { ctx.logger?.warn?.('[dsh-load-optimizer] lazy open unavailable, fallback to full read:', String(error?.message ?? error)) } catch { /* ignore */ }
      return originalOpen(id, opts)
    }
  }
  service.open.__dloLazy = true
  return { status: 'active', native: true }
}




