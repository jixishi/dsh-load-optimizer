/**
 * 按需加载（特征检测 + 回退）——用自研 Rust 原生模块完成最耗时的操作。
 *
 * 最耗时的两步都在原生侧：
 *   - zstd 多帧解压：libzstd（C，zstd crate，多线程）；
 *   - 行 JSON 解析：simd-json（Rust SIMD），**不经过 JS 的 JSON.parse**；
 * 原生函数 `readWindow(path, from, count)` 直接返回 JS 对象数组（Node-API）。
 *
 * 与之前 lubric fast-open 的区别（也是 “reading 'id'” 的根因修复）：
 *   - 不接管 sessionPersistence；header/eventCount/location 来自核心 persistence.stat()；
 *   - 只增强 sessionData.open 的只读路径；写路径/任何异常原样回退核心全量读；
 *   - 原生缺失或不支持时回退，绝不返回残缺 log。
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
    nativeMod = createRequire(import.meta.url)('../native/dsh_lazy_native.node')
  } catch {
    nativeMod = null
  }
  return nativeMod
}

function nativeReady(n) {
  return n !== null && n !== undefined && typeof n.readWindow === 'function'
}

const moduleCache = new Map()
function resolveDshPackage(name) {
  if (moduleCache.has(name)) return moduleCache.get(name)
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
  const maxEvents = Number.isFinite(options.maxEvents) ? options.maxEvents : 200000
  const originalOpen = service.open.bind(service)
  let degraded = false

  service.open = async function open(id, opts) {
    if (opts?.mode !== 'read' || degraded) return originalOpen(id, opts)
    try {
      const stat = await persistence.stat?.(id)
      if (stat === undefined || stat === null || stat.header === undefined) return originalOpen(id, opts)
      const total = stat.eventCount
      if (!Number.isSafeInteger(total) || total < minEvents) return originalOpen(id, opts)
      if (total > maxEvents) return originalOpen(id, opts)
      const target = stat.location?.path
      if (typeof target !== 'string' || target.length === 0) return originalOpen(id, opts)
      // 原生模块自行识别 JSONL 的 zstd 多帧；非 JSONL 路径回退核心。
      if (!target.includes('.jsonl')) return originalOpen(id, opts)

      const readWindow = (from, to) => native.readWindow(target, from, to - from)
      const readTail = typeof native.readTail === 'function'
        ? (count) => native.readTail(target, count)
        : (count) => readWindow(total - count, total)

      const lazy = new LazyEvents(total, readWindow)
      const windowSize = Math.min(total, 200)
      if (windowSize > 0) {
        const tail = readTail(windowSize)
        lazy.seed(total - tail.length, tail)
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
      degraded = true
      try { ctx.logger?.warn?.('[dsh-load-optimizer] lazy open unavailable, fallback to full read:', String(error?.message ?? error)) } catch { /* ignore */ }
      return originalOpen(id, opts)
    }
  }
  service.open.__dloLazy = true
  return { status: 'active', native: true }
}



