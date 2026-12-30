import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { temp, type Adapter, type Config, type Provider, type Request } from './model.ts'
import { environment, executable, invoke } from './process.ts'
import { limited } from './routing.ts'

export function flags(q: Request, model: string, schema?: string) {
  const read = q.permission === 'readonly',
    auto = q.permission === 'full_auto'
  const args = model ? ['--model', model] : []
  if (q.provider === 'codex') {
    args.push('exec', '--sandbox', read ? 'read-only' : auto ? 'danger-full-access' : 'workspace-write')
    if (q.resume) args.push('resume', q.resume)
    args.push('--json', '--skip-git-repo-check')
    if (schema) args.push('--output-schema', schema)
    args.push('-')
  } else if (q.provider === 'claude') {
    args.push(
      '-p',
      '--verbose',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--permission-mode',
      read ? 'plan' : auto ? 'bypassPermissions' : 'acceptEdits',
    )
    if (read) {
      args.push('--strict-mcp-config', '--tools', q.stage === 'review' ? 'Read,Glob,Grep,Bash' : 'Read,Glob,Grep')
      if (q.stage === 'review')
        args.push(
          '--allowedTools',
          'Bash(pnpm test),Bash(pnpm check),Bash(npm test),Bash(node --test *),Bash(pytest *),Bash(cargo test *),Bash(dotnet test *),Bash(git diff *),Bash(git status *),Bash(git log *),Bash(git show *)',
        )
    }
    if (q.resume) args.push('--resume', q.resume)
    if (schema && q.schema) args.push('--json-schema', q.schema)
  } else {
    args.push(
      '-p=',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--mode',
      read ? 'plan' : auto ? 'auto' : 'accept-edits',
    )
    if (auto) args.push('--dangerously-skip-permissions')
    else args.push('--sandbox')
    if (q.resume) args.push('--resume', q.resume)
    if (schema) args.push('--json-schema', schema)
  }
  return args
}
export function decoder(q: Request) {
  let session = '',
    output = '',
    streamed = false,
    error = ''
  const text = (value: string) => {
    if (value) q.emit({ type: 'text', value })
  }
  const tool = (value: unknown) => q.emit({ type: 'tool', value: JSON.stringify(value).slice(0, 2000) })
  function line(s: string) {
    let e
    try {
      e = JSON.parse(s)
    } catch {
      if (limited(s)) throw Error(s)
      return
    }
    const id =
      e.thread_id ??
      e.session_id ??
      e.conversation_id ??
      e.result?.conversation_id ??
      e.step_update?.conversation_id
    if (id && id !== session) {
      session = id
      q.emit({ type: 'session', value: id })
    }
    if (e.type === 'error' || e.type === 'turn.failed' || e.is_error || e.result?.status === 'ERROR') {
      error = String(e.error?.message ?? e.message ?? e.result?.error ?? e.result ?? e.error ?? s)
      if (limited(error) || e.type !== 'error') throw Error(error)
    }
    if (e.type === 'rate_limit_event' && e.rate_limit_info?.status === 'rejected')
      throw Error('Rate limit resetsAt ' + e.rate_limit_info.resetsAt)
    if (q.provider === 'codex') {
      if (e.type === 'turn.completed') error = ''
      if (e.item?.type === 'agent_message' && e.type === 'item.completed') {
        output = e.item.text
        text(output)
      } else if (e.item && e.item.type !== 'reasoning' && e.item.type !== 'agent_message') tool(e.item)
    } else if (q.provider === 'claude') {
      if (e.type === 'stream_event' && e.event?.delta?.type === 'text_delta') {
        streamed = true
        text(e.event.delta.text)
      }
      if (e.type === 'assistant')
        for (const part of e.message.content ?? []) {
          if (part.type === 'tool_use') tool(part)
          if (part.type === 'text' && !streamed) text(part.text)
        }
      if (e.type === 'result') output = e.structured_output ? JSON.stringify(e.structured_output) : e.result
    } else {
      const step = e.step_update
      if (step?.step_type === 'agent_response') text(step.text_delta)
      else if (step && !['user_input', 'thinking', 'finish'].includes(step.step_type)) tool(step)
      if (e.event === 'result')
        output =
          q.schema && e.result.structured_output ? JSON.stringify(e.result.structured_output) : e.result.response
    }
  }
  return {
    line,
    result() {
      if (error || !output?.trim()) throw Error(error || 'Missing final response')
      return output
    },
  }
}

export class CliAdapter implements Adapter {
  cfg: Config
  constructor(cfg: Config) {
    this.cfg = cfg
  }
  async doctor(p: Provider) {
    const settings = this.cfg.providers[p]
    const args = { codex: ['login', 'status'], claude: ['auth', 'status', '--text'], agy: ['usage', '--json'] }
    const out = await invoke(executable(settings.command), args[p], '', {
      env: environment(p, settings.allowApiKey),
      cwd: temp,
      timeout: 20000,
    })
    if (!out || /not logged in|not authenticated|sign in required|please log in/i.test(out))
      throw Error('Sign in required')
    if (
      !settings.allowApiKey &&
      ((p === 'codex' && !/logged in using chatgpt/i.test(out)) ||
        (p === 'claude' && !/Login method: (?:Claude|.*subscription)/i.test(out)))
    )
      throw Error('Subscription login required')
    return settings.allowApiKey ? 'Ready (API fallback enabled)' : 'Ready'
  }
  async execute(q: Request) {
    const settings = this.cfg.providers[q.provider]
    const command = executable(settings.command)
    const input =
      q.provider === 'agy' ? JSON.stringify({ event: 'user', message: { content: q.prompt } }) + '\n' : q.prompt
    const path = join(temp, 'schemas', randomUUID() + '.json')
    if (q.schema) {
      mkdirSync(join(temp, 'schemas'), { recursive: true })
      writeFileSync(path, q.schema, 'utf8')
    }
    const run = async (schema?: string) => {
      const stream = decoder(q)
      await invoke(command, flags(q, settings.model, schema), input, {
        cwd: q.cwd,
        env: environment(q.provider, settings.allowApiKey),
        timeout: q.timeout,
        signal: q.signal,
        line: stream.line,
      })
      return stream.result()
    }
    try {
      return await run(q.schema ? path : undefined)
    } catch (e) {
      if (
        q.schema &&
        /(?:unknown|unrecognized|unexpected|unsupported|invalid).{0,60}(?:json-schema|output-schema|schema)/i.test(
          String(e),
        )
      )
        return await run()
      throw e
    } finally {
      if (q.schema) rmSync(path, { force: true })
    }
  }
}
