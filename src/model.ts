import { z } from 'zod'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve, relative, isAbsolute } from 'node:path'

export const root = fileURLToPath(new URL('../', import.meta.url))
export const temp = resolve(root, '.temp')
export const configPath = resolve(root, 'orchestrator.config.json')
export const names = ['agy', 'claude', 'codex'] as const
export const requiredRoutes = ['intake', 'plan', 'implement', 'review'] as const
export const vendor = z.enum(names)
export type Provider = z.infer<typeof vendor>
export type RouteTarget = { provider: Provider; model?: string; effort?: string }
const routeEntryPattern = /^(agy|claude|codex)(?::([^@]+?))?(?:@([a-zA-Z0-9_-]+))?$/
export function parseRouteTarget(entry: string): RouteTarget {
  const m = routeEntryPattern.exec(entry.trim())
  if (!m) throw Error('Invalid route target ' + entry)
  const provider = m[1] as Provider
  const model = m[2]?.trim() || undefined
  const effort = m[3]?.trim() || undefined
  return { provider, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}
export function formatRouteTarget(target: RouteTarget): string {
  const model = target.model?.trim()
  const effort = target.effort?.trim()
  return target.provider + (model ? ':' + model : '') + (effort ? '@' + effort : '')
}
const permission = z.enum(['readonly', 'workspace_write', 'full_auto'])
export type Permission = z.infer<typeof permission>
const positive = z.int().positive()
const routeEntry = z
  .string()
  .trim()
  .refine((s) => routeEntryPattern.test(s), 'Invalid route entry (use provider[:model][@effort])')
const route = z
  .array(routeEntry)
  .min(1)
  .refine(
    (arr) => new Set(arr.map((s) => parseRouteTarget(s).provider)).size === arr.length,
    'Duplicate provider in route',
  )
const settings = z.strictObject({
  enabled: z.boolean(),
  command: z.string().trim().min(1),
  model: z.string().trim(),
  effort: z.string().trim().default(''),
  allowApiKey: z.boolean(),
})
export const configSchema = z
  .strictObject({
    port: positive.max(65535),
    maxWorkers: positive,
    maxFailures: positive,
    maxHandoffs: z.int().nonnegative(),
    maxRevisions: z.int().nonnegative(),
    workerTimeoutMs: positive,
    controlTimeoutMs: positive,
    fastPath: z.boolean(),
    confirmPlan: z.boolean().default(true),
    approveRisks: z.boolean(),
    crossReview: z.boolean(),
    worktrees: z.boolean(),
    autoMerge: z.boolean(),
    allowFullAuto: z.boolean(),
    permission,
    routes: z
      .record(z.string().trim().regex(/^[a-zA-Z0-9_-]{1,48}$/), route)
      .refine((r) => requiredRoutes.every((k) => r[k]), 'Routes must include intake, plan, implement, and review'),
    providers: z.record(vendor, settings),
  })
  .refine((c) => c.permission !== 'full_auto' || c.allowFullAuto, {
    message: 'Default permission cannot be full_auto while allowFullAuto is disabled',
    path: ['permission'],
  })
export type Config = z.infer<typeof configSchema>
export function config(file = configPath): Config {
  return configSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
}
export function saveConfig(input: unknown, file = configPath): Config {
  const parsed = configSchema.parse(input)
  mkdirSync(dirname(file), { recursive: true })
  const text = JSON.stringify(parsed, null, 2).replace(/\n/g, '\r\n') + '\r\n'
  writeFileSync(file, text, 'utf8')
  return parsed
}

const text = z.string().trim().min(1)
export const stageOverride = z.strictObject({
  provider: vendor.optional(),
  model: z.string().trim().optional(),
  effort: z.string().trim().optional(),
})
export type StageOverride = z.infer<typeof stageOverride>
export const stageOverridesSchema = z.strictObject({
  intake: stageOverride.optional(),
  plan: stageOverride.optional(),
  review: stageOverride.optional(),
})
export const taskAssignment = z.strictObject({
  id: text,
  provider: vendor.nullable().optional(),
  model: z.string().trim().optional(),
  effort: z.string().trim().optional(),
})
export const stageAssignment = z.strictObject({
  provider: vendor.nullable().optional(),
  model: z.string().trim().optional(),
  effort: z.string().trim().optional(),
})
export const assignmentInput = z.strictObject({
  tasks: z.array(taskAssignment).optional(),
  stageOverrides: z
    .strictObject({
      intake: stageAssignment.optional(),
      plan: stageAssignment.optional(),
      review: stageAssignment.optional(),
    })
    .optional(),
})
export type AssignmentInput = z.infer<typeof assignmentInput>
export const submission = z.strictObject({
  raw_prompt: text,
  workspace_path: text,
  fastPath: z.boolean().optional(),
  confirmPlan: z.boolean().optional(),
  provider: vendor.optional(),
  model: z.string().trim().optional(),
  effort: z.string().trim().optional(),
  stageOverrides: stageOverridesSchema.optional(),
  permission: permission.optional(),
})
export type Submission = z.infer<typeof submission>
const sourced = z.strictObject({ statement: text, source: text })
export const intake = z.strictObject({
  goal: text,
  nonGoals: z.array(sourced),
  facts: z.array(sourced),
  acceptance: z.array(sourced).min(1),
  questions: z.array(text),
  simple: z.boolean(),
  singleFile: z.string(),
  risks: z.array(text),
})
export const kinds = [
  'research',
  'large_context',
  'frontend_ui',
  'docs',
  'architecture',
  'refactor',
  'complex_debug',
  'implement',
  'bugfix',
  'test_write',
  'script',
] as const
const node = z.strictObject({
  id: text.regex(/^[a-zA-Z0-9_-]{1,48}$/),
  goal: text,
  kind: z.enum(kinds),
  provider: vendor.nullable(),
  depends: z.array(text),
  owned_paths: z.array(text),
  contract: z.string(),
})
export const plan = z.strictObject({
  tasks: z.array(node).min(1).max(8),
  blockers: z.array(text),
  risks: z.array(text),
})
export const review = z.strictObject({
  verdict: z.enum(['approve', 'revise', 'handoff', 'escalate']),
  task: z.string(),
  report: text,
  instructions: z.string(),
})
export const controls = { intake, plan, review }
export type Control = keyof typeof controls
export type Stage = Control | 'work'
export type Node = z.infer<typeof node>
export type Spec = z.infer<typeof intake>
export type Plan = z.infer<typeof plan>
export type Verdict = z.infer<typeof review>
export type QuotaWindow = {
  remaining: number
  resetAt?: number
}
export type Quota = {
  fiveHour?: QuotaWindow
  weekly?: QuotaWindow
  updated: number
}
export type ModelOption = {
  id: string
  label: string
  description?: string
  efforts?: string[]
  defaultEffort?: string
  effortModels?: Record<string, string>
  isDefault?: boolean
}
export type ResolvedAssignment = {
  provider: Provider
  model: string
  effort: string
  reason: string
  available: boolean
  cooling: boolean
  cooldown_until?: number
}
export type RunPreview = {
  stages: Record<Control, ResolvedAssignment>
  tasks: Record<string, ResolvedAssignment>
}
export type DoctorResult = string | { detail: string; quota?: Quota; models?: ModelOption[] }
export type Health = {
  available: boolean
  detail: string
  failures: number
  strikes: number
  cooldown_until: number
  quota?: Quota
  models?: ModelOption[]
}
export type Attempt = {
  id: string
  stage: Stage
  task?: string
  provider: Provider
  model?: string
  effort?: string
  session?: string
  resume?: string
  start: number
  end?: number
  output?: string
  status: 'running' | 'done' | 'failed' | 'interrupted' | 'aborted'
  error?: string
}
export type Change = { status: string; diff: string }
export type Task = Node & {
  status: 'pending' | 'running' | 'done' | 'cooldown' | 'aborted'
  handoffs: number
  cwd: string
  model?: string
  effort?: string
  assignedBy?: 'user' | 'planner' | 'route'
  branch?: string
  base?: string
  head?: string
  cleaned?: boolean
  result?: Change & { summary: string }
  baseline?: Record<string, string>
  next?: { mode: 'resume' | 'handoff' | 'retry'; note: string; provider?: Provider; model?: string; effort?: string }
}
export type Gate = {
  id: string
  kind: 'clarification' | 'approval' | 'escalation' | 'merge_confirm'
  message: string
  opened: number
  answer?: string
  resolved?: number
  task?: string
}
export type Run = Submission & {
  id: string
  created: number
  updated: number
  stage: Stage
  stages: { stage: Stage; start: number }[]
  status: 'running' | 'waiting' | 'cooldown' | 'completed' | 'aborted'
  permission: Permission
  replies: string[]
  spec?: Spec
  tasks: Task[]
  gates: Gate[]
  attempts: Attempt[]
  revisions: number
  report?: string
  merged?: string
  decision?: string
  repair?: { reason: string; session: string; provider: Provider }
  wake?: number
}
export type Stream = { type: 'session' | 'text' | 'tool'; value: string }
export type Request = {
  provider: Provider
  model?: string
  effort?: string
  cwd: string
  stage: Stage
  task?: string
  resume?: string
  permission: Permission
  prompt: string
  schema?: string
  timeout: number
  signal: AbortSignal
  emit: (e: Stream) => void
  quota?: (patch: Partial<Pick<Quota, 'fiveHour' | 'weekly'>>) => void
}
export interface Adapter {
  doctor(p: Provider): Promise<DoctorResult>
  execute(req: Request): Promise<string>
}
export function inside(base: string, path: string) {
  const rel = relative(base, path)
  return !isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel)
}
export function owned(base: string, input: string) {
  if (input === '*') return input
  const p = input.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (
    !p ||
    /[:*?"<>|\x00-\x1f]/.test(p) ||
    p.split('/').some((x) => !x || x === '.' || x === '..' || /[. ]$/.test(x) || /^\.git$/i.test(x))
  )
    throw Error('Invalid owned path ' + input)
  let cur = base
  for (const x of p.split('/')) {
    cur = resolve(cur, x)
    if (existsSync(cur) && !inside(base, realpathSync(cur))) throw Error('Path leaves workspace ' + p)
  }
  return p
}
export function overlaps(a: string, b: string) {
  const norm = (s: string) => s.replace(/\/+$/, '').toLowerCase() + '/'
  const x = norm(a),
    y = norm(b)
  return a === '*' || b === '*' || x.startsWith(y) || y.startsWith(x)
}
export function ownsPath(ownedPaths: string[], relPath: string, caseInsensitive = process.platform === 'win32') {
  const norm = (s: string) => {
    const clean = s.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
    return caseInsensitive ? clean.toLowerCase() : clean
  }
  const target = norm(relPath)
  return ownedPaths.some((entry) => {
    if (entry === '*') return true
    const prefix = norm(entry)
    return target === prefix || target.startsWith(prefix + '/')
  })
}
export function validatePlan(p: Plan, base: string) {
  const graph = new Map(p.tasks.map((t) => [t.id, t]))
  if (graph.size !== p.tasks.length) throw Error('Duplicate task id')
  const visiting = new Set<string>(),
    done = new Set<string>()
  function visit(id: string) {
    if (done.has(id)) return
    if (visiting.has(id)) throw Error('Cyclic dependency ' + id)
    const t = graph.get(id)
    if (!t) throw Error('Missing dependency ' + id)
    visiting.add(id)
    t.depends.forEach(visit)
    visiting.delete(id)
    done.add(id)
    t.owned_paths = t.owned_paths.map((x) => owned(base, x))
  }
  for (const t of p.tasks) visit(t.id)
  return p
}
export function validateSpec(s: Spec, base: string, checkFastPath = true) {
  if (s.simple && !s.questions.length && checkFastPath) {
    const p = owned(base, s.singleFile)
    if (p === '*' || (existsSync(resolve(base, p)) && !statSync(resolve(base, p)).isFile()))
      throw Error('Fast path requires one file')
    s.singleFile = p
  } else if (s.simple && s.singleFile.trim()) {
    s.singleFile = owned(base, s.singleFile)
  }
  for (const fact of s.facts) {
    if (fact.source.startsWith('file:')) {
      const path = owned(base, fact.source.slice(5))
      if (!existsSync(resolve(base, path))) throw Error('Unverified file ' + path)
    }
  }
  return s
}
