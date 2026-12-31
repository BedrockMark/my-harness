import { z } from 'zod'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve, relative, isAbsolute } from 'node:path'

export const root = fileURLToPath(new URL('../', import.meta.url))
export const temp = resolve(root, '.temp')
export const configPath = resolve(root, 'orchestrator.config.json')
export const names = ['agy', 'claude', 'codex'] as const
export const requiredRoutes = ['intake', 'plan', 'implement', 'review'] as const
export const presetNames = ['efficiency', 'max_power', 'burst_saver'] as const
export const presetSchema = z.enum(presetNames)
export type PresetName = z.infer<typeof presetSchema>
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
    burstGuardPct: z.int().min(0).max(50).default(10),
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
  if (file === configPath && !existsSync(file)) return defaultConfig('efficiency')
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
export const workspaceInput = z.strictObject({
  name: text.max(100),
  folders: z.array(text).min(1),
})
export type Workspace = z.infer<typeof workspaceInput> & { id: string }
export const submission = z.strictObject({
  raw_prompt: text,
  workspace_id: text.optional(),
  workspace_path: text.optional(),
  fastPath: z.boolean().optional(),
  confirmPlan: z.boolean().optional(),
  profile: presetSchema.optional(),
  provider: vendor.optional(),
  model: z.string().trim().optional(),
  effort: z.string().trim().optional(),
  stageOverrides: stageOverridesSchema.optional(),
  permission: permission.optional(),
}).refine((s) => s.workspace_id || s.workspace_path, 'Choose a workspace')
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
export const allRouteKeys = ['intake', 'plan', 'review', 'fast', ...kinds] as const
export type RouteKey = (typeof allRouteKeys)[number]
export type RouteMeta = {
  key: RouteKey
  group: 'control' | 'architecture' | 'execution' | 'discovery'
  label: string
  hint: string
}
export const routeCatalog: readonly RouteMeta[] = [
  { key: 'intake', group: 'control', label: 'Intake', hint: 'Read-only scope & JSON spec extraction (3m limit)' },
  { key: 'plan', group: 'control', label: 'Plan', hint: 'Read-only DAG split, owned paths & contracts (3m limit)' },
  { key: 'review', group: 'control', label: 'Review', hint: 'Cross-provider diff audit & test checks (3m limit)' },
  { key: 'fast', group: 'control', label: 'Fast path', hint: 'Single-file simple edit skipping planning' },
  { key: 'architecture', group: 'architecture', label: 'Architecture', hint: 'Core schemas, interfaces & high-impact design' },
  { key: 'complex_debug', group: 'architecture', label: 'Complex debug', hint: 'Subtle races, state bugs & root-cause tracing' },
  { key: 'refactor', group: 'architecture', label: 'Refactor', hint: 'Multi-file restructuring preserving behavior' },
  { key: 'implement', group: 'execution', label: 'Implement', hint: 'Scoped feature code inside a planned DAG node' },
  { key: 'bugfix', group: 'execution', label: 'Bugfix', hint: 'Targeted defect reproduction & localized patch' },
  { key: 'test_write', group: 'execution', label: 'Test write', hint: 'Unit & integration tests against fixed contracts' },
  { key: 'script', group: 'execution', label: 'Script', hint: 'CLI helpers, tooling & linear automation scripts' },
  { key: 'research', group: 'discovery', label: 'Research', hint: 'Read-only codebase recon & dependency tracing' },
  { key: 'large_context', group: 'discovery', label: 'Large context', hint: 'Wide-repo synthesis & large log ingestion' },
  { key: 'frontend_ui', group: 'discovery', label: 'Frontend UI', hint: 'HTML/CSS/component layout & interaction work' },
  { key: 'docs', group: 'discovery', label: 'Docs', hint: 'README, comments & specification prose updates' },
] as const

export type PresetSpec = {
  id: PresetName
  label: string
  summary: string
  burstGuardPct: number
  providerDefaults: Record<Provider, { model: string; effort: string }>
  routes: Record<RouteKey, string[]>
}
export const presets: Record<PresetName, PresetSpec> = {
  efficiency: {
    id: 'efficiency',
    label: 'Efficiency',
    summary: 'Balanced speed, accuracy & 5h burst quota (recommended default)',
    burstGuardPct: 10,
    providerDefaults: {
      agy: { model: 'gemini-4-neon', effort: 'high' },
      claude: { model: 'opus', effort: 'high' },
      codex: { model: 'gpt-6.3-astra', effort: 'high' },
    },
    routes: {
      intake: ['agy:gemini-helium@high', 'claude:sonnet@medium', 'codex:gpt-6.3-astra@low'],
      plan: ['claude:opus@high', 'codex:gpt-6.3-astra@high', 'agy:gemini-4-neon@high'],
      review: ['claude:opus@high', 'codex:gpt-6.3-astra@high', 'agy:gemini-4-neon@high'],
      fast: ['codex:gpt-6.3-astra@medium', 'claude:sonnet@medium', 'agy:gemini-helium@high'],
      architecture: ['claude:opus@xhigh', 'codex:gpt-6.3-astra@xhigh', 'agy:gemini-4-carbon@high'],
      complex_debug: ['claude:opus@xhigh', 'codex:gpt-6.3-astra@xhigh', 'agy:gemini-4-carbon@high'],
      refactor: ['claude:opus@high', 'codex:gpt-6.3-astra@high', 'agy:gemini-4-neon@high'],
      implement: ['codex:gpt-6.3-astra@high', 'claude:opus@high', 'agy:gemini-4-neon@high'],
      bugfix: ['codex:gpt-6.3-astra@high', 'claude:opus@high', 'agy:gemini-4-neon@high'],
      test_write: ['codex:gpt-6.3-astra@medium', 'claude:sonnet@medium', 'agy:gemini-helium@high'],
      script: ['codex:gpt-6.3-astra@medium', 'claude:sonnet@medium', 'agy:gemini-helium@medium'],
      research: ['agy:gemini-4-neon@medium', 'claude:sonnet@medium', 'codex:gpt-6.3-astra@medium'],
      large_context: ['agy:gemini-4-neon@high', 'claude:opus@high', 'codex:gpt-6.3-astra@high'],
      frontend_ui: ['agy:gemini-4-neon@high', 'claude:opus@high', 'codex:gpt-6.3-astra@high'],
      docs: ['agy:gemini-helium@medium', 'claude:sonnet@low', 'codex:gpt-6.2-sol@low'],
    },
  },
  max_power: {
    id: 'max_power',
    label: 'Max Power',
    summary: 'Flagship models & deep reasoning for toughest tasks (higher 5h burn)',
    burstGuardPct: 0,
    providerDefaults: {
      agy: { model: 'gemini-4-neon', effort: 'xhigh' },
      claude: { model: 'opus', effort: 'xhigh' },
      codex: { model: 'gpt-6.3-astra', effort: 'xhigh' },
    },
    routes: {
      intake: ['agy:gemini-4-neon@medium', 'claude:opus@medium', 'codex:gpt-6.3-astra@medium'],
      plan: ['claude:opus@xhigh', 'codex:gpt-6.3-astra@xhigh', 'agy:gemini-4-neon@high'],
      review: ['claude:opus@high', 'codex:gpt-6.3-astra@high', 'agy:gemini-4-neon@high'],
      fast: ['codex:gpt-6.3-astra@high', 'claude:opus@high', 'agy:gemini-4-neon@high'],
      architecture: ['claude:opus@xhigh', 'codex:gpt-6.3-astra@xhigh', 'agy:gemini-4-carbon@high'],
      complex_debug: ['claude:fable@xhigh', 'codex:gpt-6.3-astra@xhigh', 'agy:gemini-4-carbon@high'],
      refactor: ['claude:opus@xhigh', 'codex:gpt-6.3-astra@xhigh', 'agy:gemini-4-neon@xhigh'],
      implement: ['codex:gpt-6.3-astra@xhigh', 'claude:opus@xhigh', 'agy:gemini-4-neon@xhigh'],
      bugfix: ['codex:gpt-6.3-astra@xhigh', 'claude:opus@xhigh', 'agy:gemini-4-neon@xhigh'],
      test_write: ['codex:gpt-6.3-astra@high', 'claude:opus@high', 'agy:gemini-4-neon@high'],
      script: ['codex:gpt-6.3-astra@high', 'claude:opus@medium', 'agy:gemini-4-neon@high'],
      research: ['agy:gemini-4-neon@high', 'claude:opus@high', 'codex:gpt-6.3-astra@high'],
      large_context: ['agy:gemini-4-neon@xhigh', 'claude:opus@xhigh', 'codex:gpt-6.3-astra@xhigh'],
      frontend_ui: ['agy:gemini-4-neon@xhigh', 'claude:opus@xhigh', 'codex:gpt-6.3-astra@xhigh'],
      docs: ['agy:gemini-4-neon@medium', 'claude:opus@medium', 'codex:gpt-6.3-astra@medium'],
    },
  },
  burst_saver: {
    id: 'burst_saver',
    label: 'Burst Saver',
    summary: 'Conserves 5h rolling windows with faster tiers & early burst guard',
    burstGuardPct: 20,
    providerDefaults: {
      agy: { model: 'gemini-helium', effort: 'high' },
      claude: { model: 'sonnet', effort: 'medium' },
      codex: { model: 'gpt-6.3-astra', effort: 'medium' },
    },
    routes: {
      intake: ['agy:gemini-helium@medium', 'claude:sonnet@low', 'codex:gpt-6.3-astra@low'],
      plan: ['claude:opus@high', 'codex:gpt-6.3-astra@medium', 'agy:gemini-4-neon@medium'],
      review: ['claude:sonnet@high', 'codex:gpt-6.3-astra@medium', 'agy:gemini-4-neon@medium'],
      fast: ['codex:gpt-6.3-astra@low', 'claude:sonnet@low', 'agy:gemini-helium@medium'],
      architecture: ['claude:opus@high', 'codex:gpt-6.3-astra@high', 'agy:gemini-4-neon@high'],
      complex_debug: ['claude:opus@high', 'codex:gpt-6.3-astra@high', 'agy:gemini-4-carbon@high'],
      refactor: ['claude:sonnet@high', 'codex:gpt-6.3-astra@medium', 'agy:gemini-4-neon@medium'],
      implement: ['codex:gpt-6.3-astra@medium', 'claude:sonnet@medium', 'agy:gemini-helium@high'],
      bugfix: ['codex:gpt-6.3-astra@medium', 'claude:sonnet@high', 'agy:gemini-4-neon@medium'],
      test_write: ['codex:gpt-6.3-astra@low', 'claude:sonnet@low', 'agy:gemini-helium@medium'],
      script: ['codex:gpt-6.3-astra@low', 'claude:sonnet@low', 'agy:gemini-helium@low'],
      research: ['agy:gemini-helium@high', 'claude:sonnet@low', 'codex:gpt-6.3-astra@low'],
      large_context: ['agy:gemini-4-neon@medium', 'claude:sonnet@medium', 'codex:gpt-6.3-astra@medium'],
      frontend_ui: ['agy:gemini-4-neon@medium', 'claude:sonnet@high', 'codex:gpt-6.3-astra@medium'],
      docs: ['agy:gemini-helium@low', 'claude:sonnet@low', 'codex:gpt-6.2-sol@low'],
    },
  },
}

function cloneRoutes(routes: Record<RouteKey, string[]>): Record<string, string[]> {
  return Object.fromEntries(Object.entries(routes).map(([k, arr]) => [k, [...arr]]))
}
export function defaultConfig(preset: PresetName = 'efficiency'): Config {
  const p = presets[preset]
  return {
    port: 4789,
    maxWorkers: 3,
    maxFailures: 2,
    maxHandoffs: 2,
    maxRevisions: 2,
    workerTimeoutMs: 1200000,
    controlTimeoutMs: 180000,
    burstGuardPct: p.burstGuardPct,
    fastPath: true,
    confirmPlan: true,
    approveRisks: true,
    crossReview: true,
    worktrees: true,
    autoMerge: false,
    allowFullAuto: false,
    permission: 'workspace_write',
    routes: cloneRoutes(p.routes),
    providers: {
      agy: { enabled: true, command: 'agy', ...p.providerDefaults.agy, allowApiKey: false },
      claude: { enabled: true, command: 'claude', ...p.providerDefaults.claude, allowApiKey: false },
      codex: { enabled: true, command: 'codex', ...p.providerDefaults.codex, allowApiKey: false },
    },
  }
}
export function applyPreset(cfg: Config, name: PresetName): Config {
  const p = presets[name]
  return {
    ...cfg,
    burstGuardPct: p.burstGuardPct,
    routes: cloneRoutes(p.routes),
    providers: {
      agy: { ...cfg.providers.agy, ...p.providerDefaults.agy },
      claude: { ...cfg.providers.claude, ...p.providerDefaults.claude },
      codex: { ...cfg.providers.codex, ...p.providerDefaults.codex },
    },
  }
}
export function detectPreset(cfg: Config): PresetName | 'custom' {
  for (const name of presetNames) {
    const p = presets[name]
    if (cfg.burstGuardPct !== p.burstGuardPct) continue
    if (names.some((v) => cfg.providers[v].model !== p.providerDefaults[v].model || cfg.providers[v].effort !== p.providerDefaults[v].effort))
      continue
    const keys = Object.keys(cfg.routes)
    const pKeys = Object.keys(p.routes) as RouteKey[]
    if (keys.length !== pKeys.length) continue
    const match = pKeys.every((k) => {
      const a = cfg.routes[k]
      const b = p.routes[k]
      return Array.isArray(a) && a.length === b.length && a.every((item, i) => item === b[i])
    })
    if (match) return name
  }
  return 'custom'
}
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
export const multiFolderPlan = plan.extend({
  tasks: z.array(node.extend({ folder: positive })).min(1).max(8),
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
export type Node = z.infer<typeof node> & { folder?: number }
export type Spec = z.infer<typeof intake>
export type Plan = Omit<z.infer<typeof plan>, 'tasks'> & { tasks: Node[] }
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
  limited_since?: number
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
  fast?: boolean
  model?: string
  effort?: string
  assignedBy?: 'user' | 'planner' | 'route'
  repository?: string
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
  workspace_path: string
  workspace_name?: string
  workspace_folders?: string[]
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
  merged?: string | Record<string, string>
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
export function folderPath(folders: string[], folder = 1) {
  const path = folders[folder - 1]
  if (!path) throw Error('Unknown workspace folder ' + folder)
  return path
}
// Intake can cite files across roots. Tasks always use paths relative to their own folder.
export function scopedPath(input: string, folders: string[]) {
  const prefix = folders.length > 1 && /^@(\d+)[\\/]/.exec(input)
  if (folders.length > 1 && !prefix) throw Error('Use @N/ to identify the workspace folder for ' + input)
  const folder = prefix ? Number(prefix[1]) : 1
  const base = folderPath(folders, folder)
  const path = owned(base, prefix ? input.slice(prefix[0].length) : input)
  return { base, folder, path }
}
export function validatePlan(p: Plan, workspace: string | string[]) {
  const folders = typeof workspace === 'string' ? [workspace] : workspace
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
    const directory = folderPath(folders, t.folder)
    t.owned_paths = t.owned_paths.map((x) => owned(directory, x))
  }
  for (const t of p.tasks) visit(t.id)
  return p
}
export function validateSpec(s: Spec, workspace: string | string[], checkFastPath = true) {
  const folders = typeof workspace === 'string' ? [workspace] : workspace
  const fast = !s.questions.length && checkFastPath
  if (s.simple && (fast || s.singleFile.trim())) {
    const { base: dir, folder, path } = scopedPath(s.singleFile, folders)
    const file = resolve(dir, path)
    if (fast && (path === '*' || (existsSync(file) && !statSync(file).isFile())))
      throw Error('Fast path requires one file')
    s.singleFile = folders.length > 1 ? '@' + folder + '/' + path : path
  }
  for (const fact of s.facts) {
    if (fact.source.startsWith('file:')) {
      const file = scopedPath(fact.source.slice(5), folders)
      if (!existsSync(resolve(file.base, file.path))) throw Error('Unverified file ' + file.path)
    }
  }
  return s
}
