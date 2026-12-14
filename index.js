/**
 * dsh-load-optimizer — 会话加载优化（宿主半边）
 *
 * 合并自两个参考插件中「在当前 DSH 版本仍然有效」的优化点：
 *   - mengyihh233/dsh-optimizer：会话体检 / 归档 / 清理（其「history 跳过 assistant/chunk」补丁
 *     在 0.2.2-rc.5 已失效——v4 会话日志不再逐条持久化 assistant/chunk，且分页代码在打包的
 *     app.asar 内不可写；故剔除）。
 *   - Richard2091/dsh-session-load-tuner：客户端首屏/翻页窗口（maxMessages/minMessages/minTurns）
 *     与懒加载（由 ../client.js 实现）；其 WebSocket 压缩在 0.2.2-rc.5 网关默认已 deflate，故剔除。
 *
 * 本文件只做：会话扫描、体检、归档（移动目录到 sessions-archive，可恢复）、空会话清理，
 * 并以「模型工具 + 设置页 HTTP RPC」两种方式暴露。窗口/懒加载参数由客户端保存于 localStorage。
 *
 * 依赖：仅 Node 内置模块。工具与路由用纯对象注册，避免在 Desktop（app.asar 打包）下解析
 * @deepseek-ai/* 的困难。
 */
import { readdir, stat, mkdir, rename, open } from 'node:fs/promises'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { installLoadOptimizations } from './lib/load.js'

export const name = 'dsh-load-optimizer'
export const inject = ['tools', 'webServer']

// ---------------------------------------------------------------------------
// 路径：优先 DSH_HOME（当前版本为 W:\DSH\HOME 之类），否则退回 ~/.dsh
// ---------------------------------------------------------------------------

function dshHome() {
  const env = process.env.DSH_HOME
  if (typeof env === 'string' && env.length > 0) return env
  return join(homedir(), '.dsh')
}

function sessionsRoot() {
  return join(dshHome(), 'sessions')
}

function archiveRoot() {
  return join(dshHome(), 'sessions-archive')
}

// ---------------------------------------------------------------------------
// 会话扫描（元数据 only：大小、mtime、是否空；不读取会话内容）
// ---------------------------------------------------------------------------

async function scanSessions(root) {
  const out = []
  let workspaces
  try {
    workspaces = (await readdir(root, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name)
  } catch {
    return out
  }
  for (const ws of workspaces) {
    const wsDir = join(root, ws)
    let dirs
    try {
      dirs = (await readdir(wsDir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name)
    } catch {
      continue
    }
    for (const id of dirs) {
      const dir = join(wsDir, id)
      let sizeBytes = 0
      let mtimeMs = 0
      let hasLog = false
      try {
        const st = await stat(dir)
        mtimeMs = st.mtimeMs
      } catch {
        continue
      }
      // 当前版本日志名为 session.v4.jsonl.zstd；兼容旧命名 session.jsonl(.zstd)
      for (const candidate of ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.jsonl.zstd', 'session.jsonl']) {
        const p = join(dir, candidate)
        if (existsSync(p)) {
          try {
            const lst = await stat(p)
            sizeBytes = lst.size
            hasLog = true
          } catch { /* ignore */ }
          break
        }
      }
      out.push({ id, workspace: ws, dir, sizeBytes, mtimeMs, empty: !hasLog || sizeBytes === 0 })
    }
  }
  return out
}

function fmtMB(bytes) {
  return `${(bytes / 1048576).toFixed(1)}MB`
}

function fmtDays(mtimeMs) {
  const days = (Date.now() - mtimeMs) / 86400000
  return days < 1 ? `${Math.max(0, Math.floor(days * 24))}h` : `${Math.floor(days)}d`
}

// ---------------------------------------------------------------------------
// 体检 + 问题清单（设置页「一键优化」与工具共用）
// ---------------------------------------------------------------------------

async function scanIssues() {
  const sessions = await scanSessions(sessionsRoot())
  const totalMB = +(sessions.reduce((a, s) => a + s.sizeBytes, 0) / 1048576).toFixed(1)
  const empty = sessions.filter(s => s.empty)
  const big = sessions.filter(s => !s.empty && s.sizeBytes > 2 * 1048576)
  const oldLarge = sessions.filter(s => !s.empty && s.sizeBytes > 1048576 && s.mtimeMs < Date.now() - 7 * 86400000)
  const issues = []
  if (empty.length > 0) {
    issues.push({
      id: 'empty-sessions',
      severity: 'medium',
      title: `${empty.length} 个空/损坏会话`,
      detail: `0 字节或缺失日志的会话目录，无数据可恢复。移入 sessions-archive（可手动移回）。`,
      fix: 'cleanup_empty',
      count: empty.length,
    })
  }
  const staleBig = big.filter(s => s.mtimeMs < Date.now() - 24 * 3600000)
  if (big.length > 0) {
    issues.push({
      id: 'big-sessions',
      severity: 'medium',
      title: `${big.length} 个大会话（>2MB）`,
      detail: `最大 ${big[0] ? fmtMB(big[0].sizeBytes) : ''}；打开/切换最慢。其中 ${staleBig.length} 个 24h 未动可归档（移入 sessions-archive，可恢复）。`,
      fix: staleBig.length > 0 ? 'archive_big' : 'none',
      count: big.length,
    })
  }
  if (oldLarge.length > 0) {
    issues.push({
      id: 'old-large-sessions',
      severity: 'low',
      title: `${oldLarge.length} 个旧大会话可归档`,
      detail: '超过 7 天未动且大于 1MB 的会话，归档后列表与切换更快（移入 sessions-archive，可恢复）。',
      fix: 'archive_old',
      count: oldLarge.length,
    })
  }
  if (issues.length === 0) {
    issues.push({ id: 'all-good', severity: 'low', title: '没有发现可优化的会话', detail: '会话规模健康。', fix: 'none' })
  }
  return {
    stats: { total: sessions.length, totalMB, empty: empty.length, big: big.length, oldLarge: oldLarge.length },
    sessionsRoot: sessionsRoot(),
    archiveRoot: archiveRoot(),
    issues,
  }
}

async function moveToArchive(sessions) {
  let moved = 0
  const failed = []
  for (const s of sessions) {
    try {
      const destWs = join(archiveRoot(), s.workspace)
      await mkdir(destWs, { recursive: true })
      await rename(s.dir, join(destWs, s.id))
      moved++
    } catch (e) {
      failed.push(`${s.id}: ${String(e)}`)
    }
  }
  return { moved, failed }
}

async function applyFix(fix) {
  if (fix === 'cleanup_empty') {
    const empty = (await scanSessions(sessionsRoot())).filter(s => s.empty)
    const r = await moveToArchive(empty)
    return { ok: true, message: `已移入归档 ${r.moved}/${empty.length} 个空会话` + (r.failed.length ? `；失败 ${r.failed.length}` : '') }
  }
  if (fix === 'archive_old') {
    const targets = (await scanSessions(sessionsRoot())).filter(s => !s.empty && s.sizeBytes > 1048576 && s.mtimeMs < Date.now() - 7 * 86400000)
    const r = await moveToArchive(targets)
    return { ok: true, message: `已归档 ${r.moved}/${targets.length} 个旧大会话（可恢复）` + (r.failed.length ? `；失败 ${r.failed.length}` : '') }
  }
  if (fix === 'archive_big') {
    const targets = (await scanSessions(sessionsRoot())).filter(s => !s.empty && s.sizeBytes > 2 * 1048576 && s.mtimeMs < Date.now() - 24 * 3600000)
    const r = await moveToArchive(targets)
    return { ok: true, message: `已归档 ${r.moved}/${targets.length} 个 24h 未动的大会话（可恢复）` + (r.failed.length ? `；失败 ${r.failed.length}` : '') }
  }
  return { ok: false, message: `未知修复类型: ${fix}` }
}

// ---------------------------------------------------------------------------
// 工具输出辅助
// ---------------------------------------------------------------------------

function textTool(nameKey, descKey, parameters, execute) {
  return {
    name: nameKey,
    description: descKey,
    parameters,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: { text: { type: 'string' } },
      },
      render(_args, value) {
        return [{ type: 'text', text: value.text }]
      },
    },
    async execute(args) {
      return { text: await execute(args ?? {}) }
    },
  }
}

// ---------------------------------------------------------------------------
// 大会话预热（perf-boost 思路，但修正为跟随 DSH_HOME，只读、可中断）
// ---------------------------------------------------------------------------

async function warmFile(path, sizeBytes, budget) {
  let handle
  try {
    handle = await open(path, 'r')
  } catch {
    return 0
  }
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024)
  let read = 0
  try {
    while (read < sizeBytes && budget.remaining > 0 && Date.now() < budget.deadline) {
      const r = await handle.read(buf, 0, buf.length, read)
      if (!r || r.bytesRead <= 0) break
      read += r.bytesRead
      budget.remaining -= r.bytesRead
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
  } finally {
    await handle.close().catch(() => {})
  }
  return read
}

function startWarmup(ctx) {
  const D = { minBytes: 8 * 1048576, maxSessions: 10, maxBytes: 400 * 1048576, maxWarmMs: 180000, delayMs: 15000 }
  const state = { status: 'scheduled', warmedMB: 0, sessions: 0, lastRunAt: null }
  async function runNow() {
    state.status = 'running'
    state.warmedMB = 0
    state.sessions = 0
    try {
      const all = await scanSessions(sessionsRoot())
      const now = Date.now()
      const candidates = all
        .filter((s) => !s.empty && s.sizeBytes >= D.minBytes && s.logPath !== null && now - s.mtimeMs > 10 * 60 * 1000)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, D.maxSessions)
      const budget = { remaining: D.maxBytes, deadline: now + D.maxWarmMs }
      let total = 0
      let done = 0
      for (const s of candidates) {
        if (budget.remaining <= 0 || Date.now() > budget.deadline) break
        const read = await warmFile(s.logPath, s.sizeBytes, budget)
        if (read > 0) { total += read; done += 1 }
      }
      state.warmedMB = +(total / 1048576).toFixed(1)
      state.sessions = done
      state.status = 'done'
      state.lastRunAt = Date.now()
      return { ok: true, warmedMB: state.warmedMB, sessions: done }
    } catch (error) {
      state.status = 'error'
      return { ok: false, message: String(error) }
    }
  }
  const timer = setTimeout(() => { void runNow() }, D.delayMs)
  if (typeof timer.unref === 'function') timer.unref()
  ctx?.effect?.(() => () => { clearTimeout(timer) })
  return { state, runNow }
}

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

export function apply(ctx) {
  const env = (typeof globalThis !== 'undefined' && globalThis.process && globalThis.process.env) ? globalThis.process.env : {}
  const loadOptions = {
    fastTurnOutline: env.DSH_LOAD_OPT_FASTFOLD !== '0',
    chunkedMaterialize: env.DSH_LOAD_OPT_CHUNKED !== '0',
    lazy: env.DSH_LOAD_OPT_LAZY !== '0',
    lazyMinEvents: env.DSH_LOAD_OPT_LAZY_MIN ? Number(env.DSH_LOAD_OPT_LAZY_MIN) : undefined,
    lazyMaxBytes: env.DSH_LOAD_OPT_LAZY_MAX_MB ? Number(env.DSH_LOAD_OPT_LAZY_MAX_MB) * 1048576 : undefined,
  }
  // ---- 加载优化（fastTurnOutline 折叠加速 + 分片 materialize）----
  const loadOptimizer = installLoadOptimizations(ctx, loadOptions)
  ctx?.effect?.(() => () => loadOptimizer.dispose())
  // ---- 大会话预热（只读）----
  const warmup = startWarmup(ctx)
  // ---- 模型工具：体检 ----
  ctx.tools.register(textTool(
    'load_optimizer_audit',
    '扫描 DSH 会话目录，报告会话总数、总大小、空会话数，以及最大的 N 个会话（按文件大小），用于定位拖慢会话切换的大会话。不读取会话内容。',
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'number', description: '列出最大的几个会话，默认 15' },
        minMB: { type: 'number', description: '只列出不低于该 MB 的会话，默认 0.1' },
      },
    },
    async (args) => {
      const limit = typeof args.limit === 'number' ? args.limit : 15
      const minBytes = (typeof args.minMB === 'number' ? args.minMB : 0.1) * 1048576
      const sessions = await scanSessions(sessionsRoot())
      const totalBytes = sessions.reduce((a, s) => a + s.sizeBytes, 0)
      const empty = sessions.filter(s => s.empty)
      const big = sessions.filter(s => !s.empty && s.sizeBytes >= minBytes).sort((a, b) => b.sizeBytes - a.sizeBytes).slice(0, limit)
      const lines = []
      lines.push(`会话根目录: ${sessionsRoot()}`)
      lines.push(`会话总数: ${sessions.length} | 磁盘占用: ${fmtMB(totalBytes)} | 空会话: ${empty.length}`)
      lines.push(`大会话(≥${fmtMB(minBytes)}): ${big.length} 个，Top ${Math.min(big.length, limit)}：`)
      for (const s of big) lines.push(`  ${s.id}  ${fmtMB(s.sizeBytes)}  最后活动 ${fmtDays(s.mtimeMs)}  ${s.workspace}`)
      return lines.join('\n')
    },
  ))

  // ---- 模型工具：归档 ----
  ctx.tools.register(textTool(
    'load_optimizer_archive',
    '把不再活跃的大会话（超过 N 天未动且超过 X MB）从 sessions 目录移动到 sessions-archive（移出后 DSH 不再加载，切换立刻变快；可恢复：手动移回原工作区目录）。',
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        olderThanDays: { type: 'number', description: '超过该天数未动才归档，默认 7' },
        minMB: { type: 'number', description: '只归档不低于该 MB 的会话，默认 1' },
        ids: { type: 'string', description: '可选：明确指定要归档的 sessionId（逗号分隔），忽略其他条件' },
      },
    },
    async (args) => {
      const olderDays = typeof args.olderThanDays === 'number' ? args.olderThanDays : 7
      const minBytes = (typeof args.minMB === 'number' ? args.minMB : 1) * 1048576
      const idSet = typeof args.ids === 'string' && args.ids.length > 0 ? new Set(args.ids.split(',').map(x => x.trim()).filter(Boolean)) : null
      const cutoff = Date.now() - olderDays * 86400000
      const sessions = await scanSessions(sessionsRoot())
      const targets = sessions.filter(s => idSet ? idSet.has(s.id) : (!s.empty && s.sizeBytes >= minBytes && s.mtimeMs < cutoff))
      const r = await moveToArchive(targets)
      const lines = [`已归档 ${r.moved} 个会话到 ${archiveRoot()}。` + (r.moved === 0 ? '没有符合条件的会话。' : '')]
      for (const s of targets) lines.push(`  归档: ${s.id} (${fmtMB(s.sizeBytes)}, 最后活动 ${fmtDays(s.mtimeMs)})`)
      if (r.failed.length) lines.push(...r.failed.map(f => `  失败: ${f}`))
      lines.push('提示: 归档仅移动目录，可从 sessions-archive 手动移回恢复。')
      return lines.join('\n')
    },
  ))

  // ---- 模型工具：清理空会话 ----
  ctx.tools.register(textTool(
    'load_optimizer_cleanup',
    '扫描并处理空/损坏的会话（0 字节或无日志文件）。默认 dryRun=true 只列候选；dryRun=false 时把候选移入 sessions-archive（可恢复，不直接删除）。',
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        dryRun: { type: 'boolean', description: 'true（默认）只列候选；false 实际移入归档' },
      },
    },
    async (args) => {
      const doMove = args.dryRun === false
      const empty = (await scanSessions(sessionsRoot())).filter(s => s.empty)
      const lines = []
      if (empty.length === 0) return '没有空会话。'
      lines.push(`发现 ${empty.length} 个空会话${doMove ? '，移入归档：' : '（dryRun，未移动）：'}`)
      if (doMove) {
        const r = await moveToArchive(empty)
        for (const s of empty) lines.push(`  ${s.id}  ${s.workspace}`)
        lines.push(`已移入归档 ${r.moved} 个。`)
        if (r.failed.length) lines.push(...r.failed.map(f => `  失败: ${f}`))
      } else {
        for (const s of empty) lines.push(`  ${s.id}  ${s.workspace}`)
        lines.push('确认无误后，用 dryRun=false 再执行一次。')
      }
      return lines.join('\n')
    },
  ))

  // ---- 设置页 HTTP RPC ----
  const rpcHandlers = {
    'load-optimizer/scan': async () => {
      try {
        return { ok: true, ...(await scanIssues()) }
      } catch (e) {
        return { ok: false, message: String(e) }
      }
    },
    'load-optimizer/apply': async (args) => {
      const fix = typeof args?.fix === 'string' ? args.fix : ''
      if (!fix) return { ok: false, message: '缺少 fix 参数' }
      try {
        return await applyFix(fix)
      } catch (e) {
        return { ok: false, message: String(e) }
      }
    },
    'load-optimizer/status': async () => {
      return {
        ok: true,
        load: typeof loadOptimizer.getStatus === 'function' ? loadOptimizer.getStatus() : {},
        warmup: warmup.state,
        sessionsRoot: sessionsRoot(),
      }
    },
    'load-optimizer/warmup': async () => {
      return await warmup.runNow()
    },
  }

  const webServer = ctx.get('webServer')
  if (webServer !== undefined && typeof webServer.register === 'function') {
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/dsh-load-optimizer/rpc',
      handler: async (req, res) => {
        const request = req
        const response = res
        if (request?.method !== 'POST') {
          response.writeHead(405, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, code: 'METHOD_NOT_ALLOWED' }))
          return
        }
        let body = ''
        if (request !== undefined && typeof request[Symbol.asyncIterator] === 'function') {
          for await (const chunk of request) body += String(chunk)
        }
        let method = ''
        let args = {}
        try {
          const parsed = JSON.parse(body || '{}')
          method = typeof parsed.method === 'string' ? parsed.method : ''
          args = typeof parsed.args === 'object' && parsed.args !== null ? parsed.args : {}
        } catch {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, code: 'BAD_JSON' }))
          return
        }
        const fn = rpcHandlers[method]
        if (!fn) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, code: 'UNKNOWN_METHOD', method }))
          return
        }
        try {
          const result = await fn(args)
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify(result))
        } catch (e) {
          response.writeHead(500, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, message: String(e) }))
        }
      },
    }))
  }
}
