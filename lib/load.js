/**
 * 会话加载优化安装器（宿主侧）。
 *
 * 参考 dsh-large-proj-perf 的“加载思路”，把两项对 0.3.0-rc.1 有效、且带源码签名校验
 * 的运行时补丁合并进本插件（替代 dsh-lubric 的破坏性 sessionPersistence 接管）：
 *
 *  1. fastTurnOutline：把 turnOutline 投影冷读时的 O(n²) 整数组复制折叠换成 O(n)，
 *     并带“等价性探针”，若上游语义变化则自动跳过。
 *  2. chunkedMaterialize：把 fork/seed 首次落盘的“单巨 zstd frame”改为按事件分片的多帧，
 *     避免超大单串 / RangeError。带签名校验，不符则跳过。
 *
 * 两者都不改 dsh 源码、不改磁盘格式；失败仅降级。
 * 代码来源：dsh-large-proj-perf（MIT），已做适配与裁剪，保留原作者署名。
 */
import { installTurnOutlineFastFold } from './fast-turn-outline.js'
import { install as installChunkedMaterialize } from './chunked-materialize.js'

export function installLoadOptimizations(ctx, options = {}) {
  const disposers = []
  const status = {}
  const config = {
    fastTurnOutline: options.fastTurnOutline !== false,
    chunkedMaterialize: options.chunkedMaterialize !== false,
    materializeChunkEvents: Number.isFinite(options.materializeChunkEvents) ? options.materializeChunkEvents : 50000,
  }
  const tag = '[dsh-load-optimizer]'
  const log = (...a) => { try { ctx?.logger?.info?.(tag, ...a); } catch { /* ignore */ } ; try { console.log(tag, ...a) } catch { /* ignore */ } }
  const logErr = (...a) => { try { ctx?.logger?.error?.(tag, ...a); } catch { /* ignore */ } ; try { console.error(tag, ...a) } catch { /* ignore */ } }
  const setPatchStatus = (k, v) => { status[k] = v }
  const safeGet = (c, name) => { try { return c.get(name) } catch { return undefined } }
  const sessionLogOffset = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : undefined)
  const yieldLoop = () => new Promise((resolve) => setImmediate(resolve))
  const deps = { ctx, config, stats: {}, log, logErr, disposers, setPatchStatus, safeGet, sessionLogOffset, yieldLoop }

  try {
    installTurnOutlineFastFold(deps)
  } catch (error) {
    setPatchStatus('fastTurnOutline', 'error')
    logErr('fastTurnOutline install failed:', String(error))
  }
  // chunked materialize 是 async（内部按需动态 import）；不阻塞启动。
  Promise.resolve()
    .then(() => installChunkedMaterialize(deps))
    .catch((error) => { setPatchStatus('chunkedMaterialize', 'error'); logErr('chunkedMaterialize install failed:', String(error)) })

  return {
    status,
    getStatus: () => ({ ...status }),
    dispose() { for (const d of disposers) { try { d() } catch { /* ignore */ } } },
  }
}
