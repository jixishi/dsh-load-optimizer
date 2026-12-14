/**
 * 会话加载/运行期优化统一装配桥。
 *
 * 参考并移植 dsh-large-proj-perf（MIT，作者 orangeofcarl0-sys）在 DSH 0.3.0-rc.1 上
 * 仍然有效的能力（退役项 zeroCopyFork / coldWriteBack 不移植）：
 *   - fastTurnOutline 冷读折叠 O(n²)→O(n)
 *   - 分片 materialize（多帧 zstd）
 *   - memoryBudget 事件缓存字节预算（含 refreshStats）
 *   - renderTiming 渲染/发送计时诊断（默认关）
 *   - historyBudget 首屏条数 / 单页字节预算（默认关）
 *   - backfill 冷会话补行（默认关）
 *   - heap 上限告警
 * 全部带签名校验/能力探测，失败仅降级；不改 dsh 源码与磁盘格式。
 */
import { getHeapStatistics } from 'node:v8'

import { BACKFILL_DELAY_MS } from './constants.js'
import { createDeps, createRuntime } from './context.js'
import { KNOWN_DSH_VERSIONS, makeLogger, probeDshVersion, safeGet, sessionEventsOf, sessionLogOffset } from './runtime.js'
import { makeYieldLoop } from './yield.js'
import { createConfig, registerSettings } from './config.js'
import { makeCacheIdentity } from './cache-identity.js'
import { createRecorders, createStats } from './stats.js'
import { install as installChunkedMaterialize } from './chunked-materialize.js'
import { createBackfill } from './backfill.js'
import { installTurnOutlineFastFold } from './fast-turn-outline.js'
import { installMemoryBudget } from './memory-budget.js'
import { installRenderTiming } from './render-timing.js'
import { installHistoryBudget } from './history-budget.js'
import { installLazyOpen } from './lazy-open.js'

const withCtx = (deps, sub) => Object.freeze({ ...deps, ctx: sub })

export function installLoadOptimizations(ctx, options = {}) {
  const disposers = []
  const { config, setConfigValue } = createConfig()
  // 本插件入口的两个便捷开关（环境变量 DSH_LOAD_OPT_*），覆盖 large-proj 的同名项。
  if (options.fastTurnOutline === false) setConfigValue('fastTurnOutline', false)
  if (options.chunkedMaterialize === false) setConfigValue('chunkedMaterialize', false)
  const stats = createStats()
  const { log, logErr } = makeLogger(ctx)
  const { setPatchStatus, recordFork } = createRecorders(stats, config, log)
  const deps = createDeps({
    ctx, config, stats, log, logErr, disposers,
    safeGet, sessionEventsOf, sessionLogOffset,
    cacheIdentityOf: makeCacheIdentity(sessionLogOffset),
    yieldLoop: makeYieldLoop(config),
    setConfigValue, setPatchStatus, recordFork,
  })
  const runtime = createRuntime()

  const dshVersion = probeDshVersion()
  stats.dshVersion = dshVersion ?? null
  if (dshVersion === void 0) log('dsh version: unknown (probe failed; using signature checks)')
  else if (KNOWN_DSH_VERSIONS.includes(dshVersion)) log(`dsh version: ${dshVersion} (verified)`)
  else logErr(`dsh version: ${dshVersion} NOT in verified list (${KNOWN_DSH_VERSIONS.join('/')}); signature checks will skip on mismatch`)

  try { registerSettings(ctx, config, setConfigValue, { logErr }, disposers) } catch (e) { logErr('settings register failed', String(e)) }

  // heap 上限告警
  try {
    const limit = getHeapStatistics().heap_size_limit
    if (limit > 0 && limit < config.heapWarnBytes) log(`WARNING: V8 heap limit ${(limit / 1048576).toFixed(0)}MB (< ${(config.heapWarnBytes / 1048576).toFixed(0)}MB). Large sessions may OOM.`)
    else if (limit > 0) log(`V8 heap limit: ${(limit / 1048576).toFixed(0)}MB (ok)`)
  } catch { /* ignore */ }

  const installAll = (d) => {
    try { installTurnOutlineFastFold(d) } catch (e) { setPatchStatus('fastTurnOutline', 'error'); logErr('fastTurnOutline failed', String(e)) }
    try { Promise.resolve(installChunkedMaterialize(d)).catch((e) => logErr('chunked materialize failed', String(e))) } catch (e) { logErr('chunked materialize failed', String(e)) }
    try { installMemoryBudget(d) } catch (e) { setPatchStatus('memoryBudget', 'error'); logErr('memoryBudget failed', String(e)) }
    try { installRenderTiming(d) } catch (e) { setPatchStatus('renderTiming', 'error'); logErr('renderTiming failed', String(e)) }
    try { installHistoryBudget(d) } catch (e) { setPatchStatus('historyBudget', 'error'); logErr('historyBudget failed', String(e)) }
  }

  // 直接装配（本插件在 bundles 末尾，基础服务通常已就绪）。这能保证 turnOutline 折叠
  // 在任何会话冷读之前装好——经 ctx.inject 回调延迟装配会在首个读取之后才生效。
  installAll(deps)
  // 对可能晚于 apply 就绪的服务做一次幂等补装（仅当上一轮未 active 时）。
  if (typeof ctx.inject === 'function') {
    if (stats.patches.memoryBudget !== 'active') {
      try { ctx.inject(['sessionQuery'], (sub) => { try { installMemoryBudget(withCtx(deps, sub)) } catch (e) { logErr('memoryBudget retry failed', String(e)) } }) } catch { /* ignore */ }
    }
    if (config.renderTiming || config.maxInitialMessages > 0 || config.maxPageBytes > 0) {
      if (stats.patches.renderTiming !== 'active' || stats.patches.historyBudget !== 'active') {
        try {
          ctx.inject(['sessionController', 'sessionProjections'], (sub) => {
            const d = withCtx(deps, sub)
            if (stats.patches.renderTiming !== 'active') { try { installRenderTiming(d) } catch (e) { logErr('renderTiming retry failed', String(e)) } }
            if (stats.patches.historyBudget !== 'active') { try { installHistoryBudget(d) } catch (e) { logErr('historyBudget retry failed', String(e)) } }
          })
        } catch { /* ignore */ }
      }
    }
  }

  // 按需加载（特征检测 + 回退）：只增强 sessionData 的只读打开，失败自动回退全量。
  const lazyOptions = {
    lazy: options.lazy !== false,
    minEvents: Number.isFinite(options.lazyMinEvents) ? options.lazyMinEvents : 5000,
    maxEvents: Number.isFinite(options.lazyMaxEvents) ? options.lazyMaxEvents : undefined,
  }
  const lazyTask = Promise.resolve()
    .then(() => installLazyOpen(deps.ctx, lazyOptions))
    .then((result) => {
      setPatchStatus('lazyOpen', result.status)
      if (result.status !== 'active') log(`lazy open: ${result.status}${result.reason ? ' (' + result.reason + ')' : ''}`)
      return result
    })
    .catch((error) => { setPatchStatus('lazyOpen', 'error'); logErr('lazy open failed:', String(error)); return { status: 'error' } })
  lazyTask.then((result) => {
    if (result.status === 'inactive' && typeof ctx.inject === 'function') {
      try {
        ctx.inject(['sessionData'], (sub) => {
          installLazyOpen(sub, lazyOptions)
            .then((retry) => setPatchStatus('lazyOpen', retry.status))
            .catch((error) => { setPatchStatus('lazyOpen', 'error'); logErr('lazy open retry failed:', String(error)) })
        })
      } catch { /* ignore */ }
    }
  }).catch(() => {})

  // 冷会话补行（默认关；backfillColdSessions 内部按 config.backfillOnBoot 判断）
  let backfill = null
  try {
    backfill = createBackfill(deps)
    const timer = setTimeout(() => {
      try { backfill.markFired?.() } catch { /* ignore */ }
      Promise.resolve(backfill.backfillColdSessions()).catch((e) => logErr('backfill scan failed', String(e)))
    }, BACKFILL_DELAY_MS)
    if (typeof timer.unref === 'function') timer.unref()
    disposers.push(() => clearTimeout(timer))
  } catch (e) { logErr('backfill init failed', String(e)) }
  try {
    runtime.backfill.set({
      backfillColdSessions: () => backfill?.backfillColdSessions?.(),
      isFired: () => backfill?.isFired?.() ?? false,
    })
  } catch { /* ignore */ }

  return {
    getStatus: () => ({
      patches: { ...stats.patches },
      dshVersion: stats.dshVersion,
      config: {
        fastTurnOutline: config.fastTurnOutline,
        chunkedMaterialize: config.chunkedMaterialize,
        memoryBudgetBytes: config.memoryBudgetBytes,
        renderTiming: config.renderTiming,
        maxInitialMessages: config.maxInitialMessages,
        maxPageBytes: config.maxPageBytes,
        backfillOnBoot: config.backfillOnBoot,
      },
      memoryBudget: stats.memoryBudget
        ? { ...stats.memoryBudget, trimmed: stats.memoryBudgetTrimmed, freedBytes: stats.memoryBudgetFreedBytes, overBudget: stats.memoryBudgetOverBudget }
        : null,
      render: { snapshotCount: stats.render.snapshotCount, pages: stats.render.pages.length, jumps: stats.render.jumps },
      backfilled: stats.backfilled,
    }),
    dispose() {
      try { runtime.backfill.clear() } catch { /* ignore */ }
      for (const dispose of disposers.splice(0).reverse()) { try { dispose() } catch { /* ignore */ } }
    },
  }
}


