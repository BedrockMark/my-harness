import { randomUUID } from 'node:crypto'
import {
  names,
  submission,
  assignmentInput,
  controls,
  multiFolderPlan,
  scopedPath,
  validatePlan,
  validateSpec,
  type Adapter,
  type AssignmentInput,
  type Attempt,
  type Config,
  type Control,
  type Gate,
  type Health,
  type Plan,
  type Provider,
  type Run,
  type RunPreview,
  type Stage,
  type Submission,
  type Task,
  type Verdict,
} from './model.ts'
import { Store } from './store.ts'
import { WorkspaceCatalog } from './workspace-catalog.ts'
import { conflicts, absolutePaths, startTask, prepare, finishTask, integrate, cleanup } from './workspace.ts'
import { workerPrompt, lastAttempt, parseOutput, controlPrompt } from './prompts.ts'
import { activeQuotaWindow, limited, previewRoute, resetTime, route, writerPrimary } from './routing.ts'

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 2000)
const uuid = () => randomUUID()
const quotaWindows = ['fiveHour', 'weekly'] as const

function pruneQuota(h: Health, clearExhausted = false) {
  if (!h.quota) return
  const now = Date.now()
  for (const key of quotaWindows) {
    const w = activeQuotaWindow(h.quota[key], h.quota.updated, now)
    if (!w || (clearExhausted && w.remaining === 0)) delete h.quota[key]
  }
  if (!h.quota.fiveHour && !h.quota.weekly) delete h.quota
}

type Job = { run: Run; task?: Task; abort: AbortController; promise?: Promise<void> }
export class Engine {
  store: Store
  workspaces: WorkspaceCatalog
  cfg: Config
  adapter: Adapter
  runs = new Map<string, Run>()
  jobs = new Set<Job>()
  timer?: NodeJS.Timeout
  stopped = false
  queued = false
  constructor(store: Store, cfg: Config, adapter: Adapter) {
    this.store = store
    this.workspaces = new WorkspaceCatalog(store)
    this.cfg = cfg
    this.adapter = adapter
  }
  async doctor() {
    await Promise.all(
      names.map(async (p) => {
        const h = this.store.health[p]
        try {
          if (!this.cfg.providers[p].enabled) throw Error('Disabled')
          const res = await this.adapter.doctor(p)
          h.detail = typeof res === 'string' ? res : res.detail
          h.available = true
          if (typeof res !== 'string' && res.models?.length) {
            h.models = res.models
          }
          if (typeof res !== 'string' && res.quota) {
            h.quota = res.quota
          } else if (p !== 'claude') {
            delete h.quota
          }
          pruneQuota(h)
        } catch (err) {
          h.detail = message(err)
          h.available = false
          delete h.quota
        }
      }),
    )
    this.store.record(undefined, 'doctor', this.store.health)
    this.schedule()
    return this.store.health
  }
  async start() {
    for (const r of this.store.all()) {
      if (!r.workspace_id) {
        // Group older runs even if their original directory is now offline.
        const w = this.workspaces.single(r.workspace_path)
        r.workspace_id = w.id
        r.workspace_name = w.name
        r.workspace_folders = [r.workspace_path]
        this.store.saveRun(r)
      }
      this.runs.set(r.id, r)
      for (const a of r.attempts.filter((a) => a.status === 'running')) {
        a.status = 'interrupted'
        a.end = Date.now()
        const t = r.tasks.find((t) => t.id === a.task)
        if (t) t.status = 'pending'
        this.store.record(r, 'interrupted', { attempt: a.id })
      }
    }
    await this.doctor()
  }
  async stop() {
    this.stopped = true
    clearTimeout(this.timer)
    for (const j of this.jobs) j.abort.abort()
    await Promise.all([...this.jobs].map((j) => j.promise))
  }
  clear(p: Provider) {
    const health = this.store.health[p]
    Object.assign(health, { cooldown_until: 0, strikes: 0, failures: 0 })
    delete health.limited_since
    pruneQuota(health, true)
    this.store.record(undefined, 'clear', { provider: p })
    this.schedule()
  }
  async applyConfig(next: Config) {
    const providerChanged = names.some((p) => {
      const a = this.cfg.providers[p]
      const b = next.providers[p]
      return (
        a.enabled !== b.enabled ||
        a.command !== b.command ||
        a.allowApiKey !== b.allowApiKey ||
        (p === 'agy' && a.model !== b.model)
      )
    })
    // Mutate in place so shared references (such as CliAdapter) see updated settings immediately.
    Object.assign(this.cfg, next)
    for (const p of names) {
      if (!this.cfg.providers[p].enabled) {
        this.store.health[p].available = false
        this.store.health[p].detail = 'Disabled'
        delete this.store.health[p].quota
      }
    }
    this.store.record(undefined, 'config', { updated: Date.now() }, false)
    if (providerChanged) await this.doctor()
    else this.schedule()
  }
  get(id: string) {
    const r = this.runs.get(id)
    if (!r) throw Error('Run not found')
    return r
  }
  preview(r: Run): RunPreview {
    const tasks: RunPreview['tasks'] = {}
    for (const t of r.tasks) {
      tasks[t.id] = previewRoute(this.cfg, this.store.health, r, t)
    }
    const projectedPrimary = writerPrimary(r.tasks, (t) => tasks[t.id]?.provider, r.permission === 'readonly')
    return {
      stages: {
        intake: previewRoute(this.cfg, this.store.health, r, undefined, 'intake'),
        plan: previewRoute(this.cfg, this.store.health, r, undefined, 'plan'),
        review: previewRoute(this.cfg, this.store.health, r, undefined, 'review', projectedPrimary),
      },
      tasks,
    }
  }
  assign(r: Run, input: AssignmentInput, recordEvent = true) {
    if (['completed', 'aborted'].includes(r.status)) throw Error('Run is already finished')
    const parsed = assignmentInput.parse(input)
    for (const item of parsed.tasks ?? []) {
      const t = r.tasks.find((x) => x.id === item.id)
      if (!t) throw Error('Unknown task ' + item.id)
      if (!['pending', 'cooldown'].includes(t.status) || [...this.jobs].some((j) => j.task === t))
        throw Error('Task is no longer editable: ' + t.id)
    }
    for (const item of parsed.tasks ?? []) {
      const t = r.tasks.find((x) => x.id === item.id)!
      if (item.provider === null) {
        t.provider = null
        delete t.model
        delete t.effort
        delete t.assignedBy
      } else if (item.provider !== undefined) {
        t.provider = item.provider
        if (item.model) t.model = item.model
        else delete t.model
        if (item.effort) t.effort = item.effort
        else delete t.effort
        t.assignedBy = 'user'
      } else {
        if (item.model !== undefined) {
          if (item.model) t.model = item.model
          else delete t.model
        }
        if (item.effort !== undefined) {
          if (item.effort) t.effort = item.effort
          else delete t.effort
        }
        if (t.provider) t.assignedBy = 'user'
      }
    }
    if (parsed.stageOverrides) {
      for (const stage of ['intake', 'plan', 'review'] as const) {
        const ov = parsed.stageOverrides[stage]
        if (!ov) continue
        r.stageOverrides ??= {}
        const clean = {
          ...(ov.provider ? { provider: ov.provider } : {}),
          ...(ov.model ? { model: ov.model } : {}),
          ...(ov.effort ? { effort: ov.effort } : {}),
        }
        if (!Object.keys(clean).length) delete r.stageOverrides[stage]
        else r.stageOverrides[stage] = clean
      }
      if (r.stageOverrides && !Object.keys(r.stageOverrides).length) delete r.stageOverrides
    }
    if (recordEvent) {
      this.store.record(r, 'assign', parsed)
      this.schedule()
    }
  }
  submit(input: Submission) {
    const body = submission.parse(input)
    const permission = body.permission ?? this.cfg.permission
    if (permission === 'full_auto' && !this.cfg.allowFullAuto) throw Error('full_auto is disabled in config')
    const now = Date.now()
    const r: Run = {
      ...body,
      ...this.workspaces.snapshot(body),
      permission,
      id: uuid(),
      created: now,
      updated: now,
      stage: 'intake',
      stages: [],
      status: 'running',
      replies: [],
      tasks: [],
      gates: [],
      attempts: [],
      revisions: 0,
    }
    this.runs.set(r.id, r)
    this.enter(r, 'intake')
    return r
  }
  enter(r: Run, stage: Stage) {
    r.stage = stage
    r.stages.push({ stage, start: Date.now() })
    r.status = 'running'
    delete r.repair
    delete r.wake
    this.store.record(r, 'stage', { stage })
    this.schedule()
  }
  gate(r: Run, kind: Gate['kind'], reason: string, task?: string) {
    if (r.status === 'waiting' || r.status === 'aborted') return
    const gate: Gate = { id: uuid(), kind, message: reason, opened: Date.now(), task }
    r.status = 'waiting'
    delete r.repair
    r.gates.push(gate)
    this.store.record(r, 'gate', gate)
  }
  abort(r: Run) {
    if (['completed', 'aborted'].includes(r.status)) throw Error('Run is already finished')
    r.status = 'aborted'
    for (const t of r.tasks) if (t.status !== 'done') t.status = 'aborted'
    for (const j of this.jobs) if (j.run === r) j.abort.abort()
    this.store.record(r, 'aborted', {})
  }
  complete(r: Run) {
    r.status = 'completed'
    delete r.repair
    this.store.record(r, 'completed', { report: r.report, merged: r.merged })
  }
  answer(r: Run, id: string, answer: string, overrides?: AssignmentInput) {
    const g = r.gates.at(-1)
    if (r.status !== 'waiting' || !g || g.id !== id || !answer.trim()) throw Error('Invalid or stale gate')
    if (g.kind === 'approval' && !['approve', 'reject'].includes(answer)) throw Error('Use approve or reject')
    if (g.kind === 'merge_confirm') {
      if (!['merge', 'skip', 'reject'].includes(answer)) throw Error('Use merge, skip or reject')
      if (answer === 'merge') integrate(r, true)
    }
    if (g.kind === 'approval' && answer === 'approve' && overrides) {
      this.assign(r, overrides, false)
    }
    g.answer = answer
    g.resolved = Date.now()
    if (answer === 'reject') return this.abort(r)
    if (g.kind === 'merge_confirm') return this.complete(r)
    if (g.kind === 'clarification') {
      r.replies.push(answer)
      delete r.spec
    }
    if (g.kind === 'escalation') {
      r.decision = answer
      const t = r.tasks.find((t) => t.id === g.task)
      if (t && r.stage === 'work') t.next = { mode: 'retry', note: answer }
    }
    this.enter(r, g.kind === 'approval' ? 'work' : r.stage)
  }
  manual(
    r: Run,
    id: string,
    mode: 'resume' | 'handoff',
    note: string,
    provider?: Provider,
    model?: string,
    effort?: string,
  ) {
    const t = r.tasks.find((t) => t.id === id)
    if (!t || t.cleaned || r.merged || [...this.jobs].some((j) => j.run === r))
      throw Error('Task unavailable, merged or still running')
    const prev = lastAttempt(r, t)
    if (!prev || (mode === 'resume' && !prev.session && !prev.resume)) throw Error('No previous session')
    if (mode === 'handoff' && provider === prev.provider) throw Error('Choose a different provider')
    const g = r.gates.at(-1)
    if (r.status === 'waiting' && g && !g.resolved) {
      if (g.kind === 'approval' || g.kind === 'clarification') throw Error('Resolve the pending gate first')
      g.answer = mode
      g.resolved = Date.now()
    }
    for (const x of r.tasks) if (x.status === 'aborted') x.status = 'pending'
    const cleanModel = model?.trim() || undefined
    const cleanEffort = effort?.trim() || undefined
    t.next = {
      mode,
      note,
      provider,
      ...(cleanModel ? { model: cleanModel } : {}),
      ...(cleanEffort ? { effort: cleanEffort } : {}),
    }
    t.status = 'pending'
    delete r.report
    this.enter(r, 'work')
  }
  merge(r: Run) {
    const gate = r.gates.at(-1)
    if (r.status === 'waiting' && gate?.kind === 'merge_confirm') return this.answer(r, gate.id, 'merge')
    if (r.status !== 'completed') throw Error('Review approval required')
    integrate(r, true)
    this.store.record(r, 'merged', { head: r.merged })
  }
  clean(r: Run) {
    if (!['completed', 'aborted'].includes(r.status) || [...this.jobs].some((j) => j.run === r))
      throw Error('Finish or abort first')
    cleanup(r)
    this.store.record(r, 'cleaned', {})
  }
  schedule() {
    if (this.stopped || this.queued) return
    this.queued = true
    queueMicrotask(() => {
      this.queued = false
      if (this.stopped) return
      clearTimeout(this.timer)
      let wake = Infinity
      for (const r of this.runs.values()) {
        if (!['running', 'cooldown'].includes(r.status)) continue
        try {
          wake = Math.min(wake, this.pump(r))
        } catch (e) {
          this.gate(r, 'escalation', message(e))
        }
      }
      if (isFinite(wake)) this.timer = setTimeout(() => this.schedule(), Math.max(1, wake - Date.now()))
    })
  }
  blocked(t: Task) {
    const workers = [...this.jobs].filter((j) => j.task)
    if (workers.length >= this.cfg.maxWorkers) return true
    const paths = absolutePaths(t)
    return workers.some((j) => conflicts(absolutePaths(j.task!), paths))
  }
  pump(r: Run) {
    if (r.permission === 'full_auto' && !this.cfg.allowFullAuto)
      throw Error('Full automation is disabled. Re-enable it in config or reject this run.')
    const busy = () => [...this.jobs].some((j) => j.run === r)
    const working = r.stage === 'work'
    if (!working && busy()) return Infinity
    if (working && r.tasks.every((t) => t.status === 'done')) {
      this.enter(r, 'review')
      return Infinity
    }
    const candidates = working
      ? r.tasks.filter(
          (t) =>
            ['pending', 'cooldown'].includes(t.status) &&
            t.depends.every((d) => r.tasks.some((x) => x.id === d && x.status === 'done')),
        )
      : [undefined]
    let wake = Infinity
    for (const t of candidates) {
      if (t && this.blocked(t)) continue
      try {
        const choice = route(this.cfg, this.store.health, r, t)
        if (!choice.ready) {
          wake = Math.min(wake, choice.wake)
          if (t) t.status = 'cooldown'
          continue
        }
        if (t) {
          const prev = lastAttempt(r, t)
          if (prev && prev.provider !== choice.ready) {
            if (t.handoffs >= this.cfg.maxHandoffs && t.next?.mode !== 'handoff')
              throw Error('Automatic handoff limit reached. Select a provider manually.')
            t.handoffs++
          }
          startTask(r, t)
          t.status = 'running'
        }
        r.status = 'running'
        delete r.wake
        const job: Job = { run: r, task: t, abort: new AbortController() }
        this.jobs.add(job)
        job.promise = this.execute(job, choice.ready, choice.model, choice.effort)
          .catch((e) => {
            if (t && t.status === 'running') t.status = 'pending'
            this.gate(r, 'escalation', message(e), t?.id)
          })
          .finally(() => {
            this.jobs.delete(job)
            this.schedule()
          })
      } catch (e) {
        this.gate(r, 'escalation', message(e), t?.id)
        return Infinity
      }
    }
    if (isFinite(wake) && !busy() && r.wake !== wake) {
      r.status = 'cooldown'
      r.wake = wake
      this.store.record(r, 'cooldown', { wake })
    }
    return wake
  }
  async execute(job: Job, p: Provider, model = '', effort = '') {
    const { run: r, task: t, abort } = job
    const stage = r.stage
    const last = lastAttempt(r, t)
    const resume =
      r.repair?.session ??
      (last?.provider === p &&
      (t?.next?.mode === 'resume' ||
        last.status === 'interrupted' ||
        last.status === 'failed' ||
        t?.next?.mode === 'retry')
        ? (last.session ?? last.resume)
        : undefined)
    const input = t
      ? { prompt: workerPrompt(r, t, !!last && last.provider !== p) }
      : controlPrompt(r, stage as Control)
    const a: Attempt = {
      id: uuid(),
      provider: p,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      task: t?.id,
      stage,
      status: 'running',
      start: Date.now(),
      resume,
    }
    r.attempts.push(a)
    if (t) delete t.next
    this.store.record(r, 'attempt', a)
    const health = this.store.health[p]
    const meta = {
      attempt: a.id,
      task: a.task,
      provider: p,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      stage,
    }
    let output: string
    let quotaResetAt = 0
    try {
      output = await this.adapter.execute({
        ...input,
        stage,
        task: t?.id,
        provider: p,
        model,
        effort,
        resume,
        cwd: t?.cwd ?? r.workspace_path,
        signal: abort.signal,
        permission: t?.owned_paths.length ? r.permission : 'readonly',
        timeout: t ? this.cfg.workerTimeoutMs : this.cfg.controlTimeoutMs,
        emit: (e) => {
          if (abort.signal.aborted) return
          if (e.type === 'session') a.session = e.value
          this.store.record(r, e.type, { ...meta, value: e.value }, e.type === 'session')
        },
        quota: (patch) => {
          if (abort.signal.aborted) return
          pruneQuota(health)
          const quota = { ...health.quota, updated: Date.now() }
          for (const key of quotaWindows) {
            const w = patch[key]
            if (!w) continue
            // A partial event can omit the reset reported by an earlier one.
            quota[key] = { ...quota[key], ...w }
            if (w.remaining === 0) quotaResetAt = Math.max(quotaResetAt, quota[key].resetAt ?? 0)
          }
          health.quota = quota
          this.store.record(undefined, 'doctor', this.store.health)
        },
      })
      abort.signal.throwIfAborted()
    } catch (e) {
      a.end = Date.now()
      if (abort.signal.aborted) {
        a.status = this.stopped ? 'interrupted' : 'aborted'
        if (/taskkill/i.test(message(e))) a.error = message(e)
        if (t && this.stopped) t.status = 'pending'
      } else {
        a.error = message(e)
        a.status = 'failed'
        if (t) t.status = 'pending'
        const rejected = limited(a.error)
        if (/not logged in|unauthenticated|sign in required|please log in|ENOENT/i.test(a.error)) {
          health.available = false
          health.detail = a.error
        } else if (rejected || ++health.failures >= this.cfg.maxFailures) {
          // Some CLIs report a limit without identifying a 5h or weekly window.
          health.limited_since = rejected ? a.end : undefined
          health.cooldown_until = resetTime(a.error, health.strikes++, a.end, rejected ? quotaResetAt : 0)
          health.failures = 0
        }
        if (r.repair) this.gate(r, 'escalation', a.error)
      }
      this.store.record(r, a.status, { ...meta, error: a.error, cooldown_until: health.cooldown_until })
      return
    }
    health.failures = 0
    if (health.cooldown_until <= Date.now()) health.strikes = 0
    a.end = Date.now()
    a.output = output.slice(-12000)
    a.status = 'done'
    try {
      if (t) {
        t.result = { summary: a.output, ...finishTask(r, t) }
        t.status = 'done'
      } else this.control(r, stage as Control, parseOutput(output))
    } catch (err) {
      a.status = 'failed'
      a.error = message(err)
      if (t) t.status = 'pending'
      if (!t && !r.repair && a.session) r.repair = { reason: a.error, session: a.session, provider: p }
      else this.gate(r, 'escalation', a.error, t?.id)
    }
    this.store.record(r, a.status, { ...meta, error: a.error })
  }
  control(r: Run, stage: Control, value: unknown) {
    const folders = r.workspace_folders ?? [r.workspace_path]
    if (stage === 'intake') {
      const useFastPath = r.fastPath ?? this.cfg.fastPath
      const s = validateSpec(controls.intake.parse(value), folders, useFastPath)
      delete r.repair
      r.spec = s
      if (s.questions.length) {
        if (r.replies.length < 2) return this.gate(r, 'clarification', s.questions.join('\n'))
        return this.gate(r, 'escalation', s.questions.join('\n'))
      }
      if (useFastPath && s.simple) {
        const { folder, path } = scopedPath(s.singleFile, folders)
        return this.acceptPlan(
          r,
          {
            tasks: [
              {
                id: 'main',
                goal: s.goal,
                ...(folders.length > 1 ? { folder } : {}),
                owned_paths: [path],
                kind: 'implement',
                provider: null,
                depends: [],
                contract: '',
              },
            ],
            blockers: [],
            risks: [],
          },
          true,
        )
      }
      this.enter(r, 'plan')
    } else if (stage === 'plan') {
      const parsed = (folders.length > 1 ? multiFolderPlan : controls.plan).parse(value)
      delete r.repair
      this.acceptPlan(r, parsed, false)
    } else {
      const parsed = controls.review.parse(value)
      delete r.repair
      this.verdict(r, parsed)
    }
  }
  acceptPlan(r: Run, plan: Plan, isFastPath = false) {
    r.tasks = prepare(r, validatePlan(plan, r.workspace_folders ?? r.workspace_path), this.cfg.worktrees)
    if (isFastPath) {
      for (const t of r.tasks) t.fast = true
    }
    const risks = [...(r.spec?.risks ?? []), ...plan.blockers, ...plan.risks]
    if (risks.length && this.cfg.approveRisks) return this.gate(r, 'approval', risks.join('\n'))
    const shouldConfirm = r.confirmPlan ?? this.cfg.confirmPlan
    if (!isFastPath && shouldConfirm) {
      return this.gate(r, 'approval', 'Review planned tasks and model assignments before starting workers.')
    }
    this.enter(r, 'work')
  }
  verdict(r: Run, v: Verdict) {
    const t = r.tasks.find((t) => t.id === v.task)
    r.report = v.report
    if (v.verdict === 'approve') {
      if (!r.tasks.some((x) => x.branch)) return this.complete(r)
      if (this.cfg.autoMerge) {
        try {
          integrate(r, true)
          return this.complete(r)
        } catch (e) {
          return this.gate(r, 'merge_confirm', message(e))
        }
      }
      return this.gate(r, 'merge_confirm', v.report)
    }
    const note = v.instructions || v.report
    if (v.verdict === 'escalate') return this.gate(r, 'escalation', note, t?.id)
    if (!t) throw Error('Reviewer must identify an existing task')
    if (r.revisions >= this.cfg.maxRevisions || (v.verdict === 'handoff' && t.handoffs >= this.cfg.maxHandoffs))
      return this.gate(r, 'escalation', 'Revision or handoff limit reached. ' + note, t.id)
    const last = lastAttempt(r, t)
    if (v.verdict === 'revise' && !last?.session && !last?.resume)
      return this.gate(r, 'escalation', 'No resumable session. ' + note, t.id)
    r.revisions++
    t.next = { mode: v.verdict === 'revise' ? 'resume' : 'handoff', note }
    t.status = 'pending'
    this.enter(r, 'work')
  }
}
