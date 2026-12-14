/**
 * 按需加载（特征检测 + 回退）——把 dsh-lubric 的 fast-open 思路在 0.3.0-rc.1 上跑通。
 *
 * 关键差异（也是之前 “reading 'id'” 的根因修复）：
 *  - 不再接管 sessionPersistence，只增强 sessionData.open 的只读路径；
 *  - header/eventCount 来自**核心 persistence.stat()**（不是润滑 backend 里对原生扁平 header 的误解析）；
 *  - 窗口读取走后端无关的原生 readWindow(backend,target,id,from,to)：JSONL 的事件下标
 *    已在原生侧剔除 header（见 store/jsonl.rs）；SQLite 走 sqliteReadWindow；
 *  - 原生缺失 / 后端不支持 / 任何异常 → **原样回退核心全量 open**，绝不返回形状残缺的 log。
 *
 * 原生模块来自 dsh-lubric（MIT，native/lubric_native.node）。检测不到即视为不可用。
 */
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

let nativeLoaded = false
let nativeMod = null

function loadNative() {
  if (nativeLoaded) return nativeMod
  nativeLoaded = true
  try {
    nativeMod = createRequire(import.meta.url)('../native/lubric_native.node')
  } catch {
    nativeMod = null
  }
  return nativeMod
}

function nativeReady(n) {
  return n !== null && n !== undefined
    && typeof n.readWindow === 'function'
    && (typeof n.sqliteReadWindow === 'function' || true)
}

const moduleCache = new Map()
function resolveDshPackage(name) {
  if (moduleCache.has(name)) return moduleCache.get(name)
  const require = createRequire(import.meta.url)
  const anchors = [import.meta.url, process.argv[1], join(process.cwd(), 'index.js')]
  const errors = []
  for (const anchor of anchors) {
    if (typeof anchor !== 'string' || anchor.length === 0) continue
    try {
      const resolved = createRequire(anchor).resolve(name)
      moduleCache.set(name, resolved)
      return resolved
    } catch (error) { errors.push(String(error?.message ?? error)) }
  }
  throw new Error('cannot resolve ' + name + ': ' + errors.join(' | '))
}
const loads = new Map()
function loadDshModule(name) {
  if (!loads.has(name)) loads.set(name, import(pathToFileURL(resolveDshPackage(name)).href))
  return loads.get(name)
}

function decodeWindow(ends, text) {
  const buffer = Buffer.from(text)
  const table = new Uint32Array(ends.buffer, ends.byteOffset, ends.byteLength / 4)
  const out = new Array(table.length)
  let start = 0
  for (let i = 0; i < table.length; i++) {
    out[i] = JSON.parse(buffer.subarray(start, table[i]).toString('utf8'))
    start = table[i]
  }
  return out
}

class LazyEvents {
  constructor(total, readWindow) {
    this.count = total
    this.readWindow = readWindow
    this.cache = new Map()
  }
  seed(base, events) { for (let i = 0; i < events.length; i++) this.cache.set(base + i, events[i]) }
  load(from, to) {
    if (to <= from || from >= this.count) return
    const events = this.readWindow(from, Math.min(to, this.count))
    for (let i = 0; i < events.length; i++) this.cache.set(from + i, events[i])
  }
  at(index) {
    if (typeof index !== 'number' || index < 0 || index >= this.count) return undefined
    if (this.cache.has(index)) return this.cache.get(index)
    this.load(Math.max(0, index - 250), Math.min(this.count, index + 250))
    return this.cache.get(index)
  }
  slice(from = 0, to = this.count) {
    const out = []
    for (let i = from; i < to && i < this.count; i++) {
      if (!this.cache.has(i)) this.load(i, Math.min(this.count, i + 500))
      out.push(this.cache.get(i))
    }
    return out
  }
  *[Symbol.iterator]() {
    for (let i = 0; i < this.count; i++) {
      if (!this.cache.has(i)) this.load(i, Math.min(this.count, i + 5000))
      yield this.cache.get(i)
    }
  }
  push(event) { this.cache.set(this.count, event); this.count += 1 }
  toArray() { return this.slice(0, this.count) }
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

/**
 * 安装按需加载。返回 {status}。
 * status: active | off | unavailable | inactive | error
 */
export async function installLazyOpen(ctx, options = {}) {
  if (options.lazy === false) return { status: 'off' }
  const native = loadNative()
  if (!nativeReady(native)) return { status: 'unavailable', reason: 'native module not loadable' }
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
  // 安全阈值：JSONL 的原生 readWindow 目前是“全量解压后切窗”，超大文件会顶爆 V8 堆。
  // 超过阈值直接回退核心全量读（核心读已验证可用），避免 OOM。
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : 96 * 1048576
  const originalOpen = service.open.bind(service)
  let degraded = false

  service.open = async function open(id, opts) {
    if (opts?.mode !== 'read' || degraded) return originalOpen(id, opts)
    try {
      const stat = await persistence.stat?.(id)
      if (stat === undefined || stat === null || stat.header === undefined) return originalOpen(id, opts)
      const total = stat.eventCount
      if (!Number.isSafeInteger(total) || total < minEvents) return originalOpen(id, opts)
      if (!Number.isFinite(stat.sizeBytes) || stat.sizeBytes > maxBytes) return originalOpen(id, opts)
      const target = stat.location?.path
      if (typeof target !== 'string' || target.length === 0) return originalOpen(id, opts)
      const backend = target.endsWith('.sqlite') || target.endsWith('.sqlite3') ? 'sqlite' : 'jsonl'
      if (backend === 'jsonl' && !target.includes('.jsonl')) return originalOpen(id, opts)

      const readWindow = (from, to) => {
        if (backend === 'sqlite') {
          if (typeof native.sqliteReadWindow !== 'function') throw new Error('sqliteReadWindow unavailable')
          const { ends, text } = native.sqliteReadWindow(target, stat.header.id, from, to)
          return decodeWindow(ends, text)
        }
        const { ends, text } = native.readWindow('jsonl', target, stat.header.id, from, to)
        return decodeWindow(ends, text)
      }

      const lazy = new LazyEvents(total, readWindow)
      const windowSize = Math.min(total, 200)
      if (windowSize > 0) {
        try { lazy.seed(total - windowSize, readWindow(total - windowSize, total)) } catch { /* 预读失败不致命 */ }
      }
      const log = {
        header: structuredClone(stat.header),
        inheritedEventCount: stat.inheritedEventCount ?? 0,
        events: lazy.proxy(),
      }
      const data = new mods.ReadonlyArraySessionData(log, service)
      try {
        const cache = ctx.get('sessionProjectionCache')
        const rows = cache?.checkpointRowsFor?.(data) ?? {}
        if (typeof service.states?.restoreFromCheckpoint === 'function') service.states.restoreFromCheckpoint(data, rows)
      } catch { /* 缓存行不可用不影响读取 */ }
      return data
    } catch (error) {
      // 特征检测失败：本进程永久回退全量读，绝不返回残缺 log（修 “reading 'id'”）。
      degraded = true
      try { ctx.logger?.warn?.('[dsh-load-optimizer] lazy open unavailable, fallback to full read:', String(error?.message ?? error)) } catch { /* ignore */ }
      return originalOpen(id, opts)
    }
  }
  service.open.__dloLazy = true
  return { status: 'active', native: true }
}
