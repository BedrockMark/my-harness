import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { Provider } from './model.ts'
import { limited } from './routing.ts'

const win = process.platform === 'win32'
const keys = {
  codex: ['OPENAI_API_KEY'],
  claude: ['ANTHROPIC_API_KEY'],
  agy: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
}
export function environment(p: Provider, allow: boolean, env = process.env) {
  const copy = { ...env, PYTHONIOENCODING: 'utf-8', FORCE_COLOR: '0', NO_COLOR: '1' } as NodeJS.ProcessEnv
  for (const key of Object.keys(copy)) {
    const k = key.toUpperCase()
    if (Object.values(keys).flat().includes(k) && !(allow && keys[p].includes(k))) delete copy[key]
  }
  return copy
}
export function executable(command: string) {
  const dirs =
    isAbsolute(command) || /[\\/]/.test(command)
      ? ['']
      : [...(process.env.PATH ?? '').split(delimiter), join(process.env.LOCALAPPDATA ?? '', 'agy', 'bin')]
  for (const dir of dirs)
    for (const suffix of win && !extname(command) ? ['.exe', '.cmd', '.ps1'] : ['']) {
      const file = resolve(dir.replaceAll('"', ''), command + suffix)
      if (!existsSync(file) || !statSync(file).isFile()) continue
      if (/\.(cmd|ps1)$/i.test(file)) {
        const contents = readFileSync(file, 'utf8')
        const target = /(?:%dp0%|%~dp0|\$basedir)[\\/]([^"'\r\n]*?\.[cm]?js)["']/i.exec(contents)?.[1]
        if (!target) continue
        const script = resolve(dirname(file), target)
        if (existsSync(script)) return [process.execPath, script]
        continue
      }
      if (/\.[cm]?js$/i.test(file)) return [process.execPath, file]
      if (!win || /\.exe$/i.test(file)) return [file]
    }
  throw Error('CLI not installed or unrecognized wrapper: ' + command)
}
export function terminate(pid: number) {
  if (win)
    return new Promise<void>((done, reject) => {
      const proc = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let diagnostic = ''
      proc.stderr.setEncoding('utf8').on('data', (chunk) => {
        diagnostic += chunk
      })
      proc.stdout.resume()
      proc.on('error', reject)
      proc.on('close', (code) => {
        if (code === 0) return done()
        // A short-lived child can exit between taskkill enumerating and stopping it.
        const failed = [...diagnostic.matchAll(/PID\s+(\d+)/gi)].map((m) => Number(m[1]))
        setTimeout(() => {
          const remaining = [...new Set([pid, ...failed])].filter((id) => {
            try {
              process.kill(id, 0)
              return true
            } catch (e) {
              return (e as NodeJS.ErrnoException).code !== 'ESRCH'
            }
          })
          if (!remaining.length && (failed.length || code === 128)) done()
          else reject(Error('taskkill exit ' + code + '; remaining PIDs ' + remaining.join(',')))
        }, 150)
      })
    })
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {}
  return Promise.resolve()
}

export function invoke(
  command: string[],
  args: string[],
  input: string,
  options: {
    env: NodeJS.ProcessEnv
    cwd: string
    timeout: number
    signal?: AbortSignal
    line?: (s: string) => void
  },
) {
  return new Promise<string>((ok, fail) => {
    const { env, cwd, signal, line } = options
    signal?.throwIfAborted()
    const child = spawn(command[0], [...command.slice(1), ...args], {
      env,
      cwd,
      windowsHide: true,
      detached: !win,
      stdio: 'pipe',
    })
    let failure: Error | undefined,
      killing: Promise<void> | undefined,
      settled = false
    let stderr = '',
      stdout = ''
    let killGuard: NodeJS.Timeout | undefined
    function settle(err?: Error, value?: string) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killGuard)
      signal?.removeEventListener('abort', abort)
      if (err) fail(err)
      else ok(value ?? '')
    }
    function stop(error: Error) {
      if (failure) return
      failure = error
      if (child.pid && child.exitCode === null) {
        killing = terminate(child.pid).catch((e) => {
          failure = e
          try {
            child.kill('SIGKILL')
          } catch {}
          killGuard = setTimeout(() => settle(failure), 500)
        })
      }
    }
    const abort = () => stop(Error('Aborted'))
    const timer = setTimeout(() => stop(Error('CLI timeout')), options.timeout)
    signal?.addEventListener('abort', abort, { once: true })
    child.on('error', (e) => {
      failure = e
    })
    child.stdout.setEncoding('utf8')
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', (s) => {
      if (failure) return
      if (!line) stdout = (stdout + s + '\n').slice(-16000)
      else
        try {
          line(s)
        } catch (e) {
          stop(e as Error)
        }
    })
    child.stderr.setEncoding('utf8').on('data', (s) => {
      stderr = (stderr + s).slice(-5000)
      if (line && limited(stderr) && !/allowed_warning/i.test(stderr)) stop(Error(stderr.slice(-1800)))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input, 'utf8')
    child.on('close', async (code) => {
      clearTimeout(timer)
      clearTimeout(killGuard)
      signal?.removeEventListener('abort', abort)
      await killing
      if (failure) settle(failure)
      else if (code !== 0) settle(Error((stderr || stdout || 'CLI exit ' + code).trim().slice(-1800)))
      else settle(undefined, (stdout + stderr).trim())
    })
  })
}
