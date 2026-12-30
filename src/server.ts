import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  applyPreset,
  configPath,
  detectPreset,
  kinds,
  names,
  presetSchema,
  presets,
  root,
  routeCatalog,
  saveConfig,
  vendor,
} from './model.ts'
import { Engine } from './engine.ts'
import { auditModelCatalog, previewConfiguredRoutes } from './routing.ts'
import type { Event } from './store.ts'
import { changes, integrate } from './workspace.ts'
import { browseFolders } from './workspace-catalog.ts'
import { searchWorkspaceFiles } from './workspace-files.ts'

const workspaceFilesInput = z
  .strictObject({
    workspace_id: z.string().trim().min(1).optional(),
    workspace_path: z.string().trim().min(1).optional(),
    run_id: z.string().trim().min(1).optional(),
    query: z.string().max(260).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .refine((v) => v.run_id || v.workspace_id || v.workspace_path, 'Workspace or run required')

const assets: Record<string, string> = {
  'index.html': 'text/html',
  'app.js': 'text/javascript',
  'workspaces.js': 'text/javascript',
  'mentions.js': 'text/javascript',
  'style.css': 'text/css',
  'font.css': 'text/css',
  'OFL.txt': 'text/plain',
  'favicon.svg': 'image/svg+xml',
}
function stream(engine: Engine, res: ServerResponse, id: string, after: number) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  res.write('retry: 1500\n\n')
  const { store } = engine
  let paused = false
  function send(e: Event) {
    if (paused || e.seq <= after || (id && e.run !== id)) return
    after = e.seq
    if (!res.write('id: ' + e.seq + '\ndata: ' + JSON.stringify(e) + '\n\n')) {
      paused = true
      res.once('drain', replay)
    }
  }
  function replay() {
    paused = false
    for (;;) {
      const batch = store.replay(after, id)
      for (const e of batch) send(e)
      if (paused || batch.length < 500) break
    }
  }
  const timer = setInterval(() => {
    if (!paused) res.write(': ping\n\n')
  }, 15000)
  res.on('close', () => {
    clearInterval(timer)
    store.bus.off('event', send)
  })
  store.bus.on('event', send)
  replay()
}
async function body(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > 1024 * 1024) throw Error('Request too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}
export function controlServer(engine: Engine, restart?: () => Promise<void>, cfgFile = configPath) {
  let ready = false,
    closing = false,
    activePort = engine.cfg.port
  const server = createServer(async (req, res) => {
    const json = (data: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(data))
    }
    try {
      const host = '127.0.0.1:' + req.socket.localPort
      const origin = 'http://' + host
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; img-src 'self' data:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      )
      res.setHeader('X-Content-Type-Options', 'nosniff')
      if (
        req.headers.host !== host ||
        (req.headers.origin && req.headers.origin !== origin) ||
        (req.method !== 'GET' && (req.method !== 'POST' || req.headers['x-dove'] !== '1'))
      )
        return json({ error: 'Local requests only' }, 403)
      const url = new URL(req.url!, origin)
      const path = url.pathname,
        get = req.method === 'GET'
      const file = path === '/' ? 'index.html' : path.slice(1)
      if (get && Object.hasOwn(assets, file)) {
        res.setHeader('Content-Type', assets[file] + '; charset=utf-8')
        return res.end(readFileSync(join(root, 'web', file)))
      }
      if (get && path === '/api/status')
        return json({
          app: 'dove',
          ready,
          pid: process.pid,
          port: activePort,
          configPort: engine.cfg.port,
          restartRequired: activePort !== 0 && engine.cfg.port !== activePort,
          canRestart: !!restart,
          latestSeq: engine.store.latestSeq(),
          workspace: root,
          workspaces: engine.workspaces.items,
          health: engine.store.health,
          providers: engine.cfg.providers,
          routes: engine.cfg.routes,
          burstGuardPct: engine.cfg.burstGuardPct,
          preset: detectPreset(engine.cfg),
          presets,
          routeCatalog,
          routePreview: previewConfiguredRoutes(engine.cfg, engine.store.health),
          allowFullAuto: engine.cfg.allowFullAuto,
          maxWorkers: engine.cfg.maxWorkers,
          maxFailures: engine.cfg.maxFailures,
          maxHandoffs: engine.cfg.maxHandoffs,
          maxRevisions: engine.cfg.maxRevisions,
          controlTimeoutMs: engine.cfg.controlTimeoutMs,
          workerTimeoutMs: engine.cfg.workerTimeoutMs,
          fastPath: engine.cfg.fastPath,
          confirmPlan: engine.cfg.confirmPlan,
          approveRisks: engine.cfg.approveRisks,
          worktrees: engine.cfg.worktrees,
          crossReview: engine.cfg.crossReview,
          autoMerge: engine.cfg.autoMerge,
          permission: engine.cfg.permission,
        })
      if (!get && path === '/api/stop') {
        res.once('finish', shutdown)
        return json({ stopping: true })
      }
      if (!get && path === '/api/restart' && restart && !closing) {
        res.once('finish', () => {
          void shutdown().then(restart)
        })
        return json({ restarting: true })
      }
      if (!ready || closing) return json({ error: 'Daemon starting or stopping' }, 503)
      const data = get ? {} : await body(req)
      if (get && path === '/api/events') {
        const after = z.coerce
          .number()
          .int()
          .nonnegative()
          .parse(req.headers['last-event-id'] ?? url.searchParams.get('afterSeq') ?? 0)
        return stream(engine, res, url.searchParams.get('run') ?? '', after)
      }
      if (!get && path === '/api/doctor') return json(await engine.doctor())
      if (!get && path === '/api/folders') return json(await browseFolders(z.string().trim().optional().parse(data.path)))
      if (!get && path === '/api/workspace-files') {
        const q = workspaceFilesInput.parse(data)
        const folders = q.run_id
          ? (engine.get(q.run_id).workspace_folders ?? [engine.get(q.run_id).workspace_path])
          : engine.workspaces.snapshot({ workspace_id: q.workspace_id, workspace_path: q.workspace_path })
              .workspace_folders
        return json(searchWorkspaceFiles(folders, q.query ?? '', q.limit ?? 30))
      }
      if (path === '/api/workspaces') {
        if (get) return json(engine.workspaces.items)
        return json(engine.workspaces.save(data), 201)
      }
      const workspace = /^\/api\/workspaces\/([\w-]+)$/.exec(path)
      if (!get && workspace) return json(engine.workspaces.save(data, workspace[1]))
      if (get && path === '/api/audit') return json(auditModelCatalog(engine.cfg, engine.store.health))
      if (path === '/api/config') {
        if (get)
          return json({
            config: engine.cfg,
            preset: detectPreset(engine.cfg),
            presets,
            routeCatalog,
            routePreview: previewConfiguredRoutes(engine.cfg, engine.store.health),
            activePort,
            restartRequired: activePort !== 0 && engine.cfg.port !== activePort,
            canRestart: !!restart,
            kinds: [...kinds],
            providers: [...names],
          })
        const nextInput =
          data && typeof data === 'object' && typeof data.preset === 'string' && Object.keys(data).length === 1
            ? applyPreset(structuredClone(engine.cfg), presetSchema.parse(data.preset))
            : data
        const saved = saveConfig(nextInput, cfgFile)
        await engine.applyConfig(saved)
        return json({
          config: saved,
          preset: detectPreset(saved),
          routePreview: previewConfiguredRoutes(saved, engine.store.health),
          activePort,
          restartRequired: activePort !== 0 && saved.port !== activePort,
          canRestart: !!restart,
          health: engine.store.health,
        })
      }
      if (!get && path === '/api/clear') {
        engine.clear(vendor.parse(data.provider))
        return json(engine.store.health)
      }
      if (path === '/api/runs') {
        if (!get) return json(engine.submit(data), 201)
        return json(
          [...engine.runs.values()]
            .sort((a, b) => b.created - a.created)
            .map((r) => ({
              id: r.id,
              raw_prompt: r.raw_prompt.slice(0, 150),
              workspace_id: r.workspace_id,
              workspace_path: r.workspace_path,
              workspace_name: r.workspace_name,
              workspace_folders: r.workspace_folders,
              status: r.status,
              stage: r.stage,
              permission: r.permission,
              created: r.created,
              updated: r.updated,
              taskCount: r.tasks.length,
              doneCount: r.tasks.filter((t) => t.status === 'done').length,
              gate: r.status === 'waiting' ? r.gates.at(-1)?.kind : undefined,
              wake: r.status === 'cooldown' ? r.wake : undefined,
            })),
        )
      }
      const match = /^\/api\/runs\/([\w-]+)(?:\/([a-z]+))?$/.exec(path)
      if (!match) return json({ error: 'Unknown route' }, 404)
      const [, id, action] = match,
        r = engine.get(id)
      const withPreview = () => ({ ...r, preview: engine.preview(r) })
      if (get && !action) return json(withPreview())
      if (get && action === 'diff')
        return json(
          r.tasks.map((t) => ({
            task: t.id,
            branch: t.branch,
            ...(t.result && t.status === 'done' ? t.result : changes(t)),
          })),
        )
      if (get && action === 'preflight') return json({ head: integrate(r) })
      if (get) return json({ error: 'Unknown action' }, 404)
      switch (action) {
        case 'abort':
          engine.abort(r)
          break
        case 'assign':
          engine.assign(r, data)
          break
        case 'gate': {
          const overrides =
            data.tasks !== undefined || data.stageOverrides !== undefined
              ? { tasks: data.tasks, stageOverrides: data.stageOverrides }
              : undefined
          engine.answer(r, z.string().parse(data.id), z.string().trim().min(1).parse(data.answer), overrides)
          break
        }
        case 'resume':
        case 'handoff':
          engine.manual(
            r,
            z.string().parse(data.task),
            action,
            z.string().trim().min(1).parse(data.note),
            vendor.optional().parse(data.provider),
            z.string().trim().optional().parse(data.model),
            z.string().trim().optional().parse(data.effort),
          )
          break
        case 'merge':
          engine.merge(r)
          break
        case 'cleanup':
          engine.clean(r)
          break
        default:
          return json({ error: 'Unknown action' }, 404)
      }
      json(withPreview())
    } catch (e) {
      const err =
        e instanceof z.ZodError
          ? e.issues.map((i) => (i.path.length ? i.path.join('.') + ': ' : '') + i.message).join('; ')
          : e instanceof Error
            ? e.message
            : String(e)
      if (!res.headersSent) json({ error: err }, 400)
      else res.destroy()
    }
  })
  let starting: Promise<void>
  async function listen() {
    await new Promise<void>((ok, fail) => {
      server.once('error', fail)
      server.listen(engine.cfg.port, '127.0.0.1', () => {
        server.off('error', fail)
        const addr = server.address()
        if (addr && typeof addr !== 'string') activePort = addr.port
        ok()
      })
    })
    starting = engine.start()
    await starting
    ready = true
  }
  async function shutdown() {
    if (closing) return
    closing = true
    ready = false
    server.close()
    server.closeAllConnections()
    await starting
    await engine.stop()
    engine.store.db.close()
  }
  return { server, listen, shutdown }
}
