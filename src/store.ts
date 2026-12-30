import { DatabaseSync } from 'node:sqlite'
import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { names, temp, type Run, type Health, type Provider, type Workspace } from './model.ts'

export type Event = { seq: number; time: number; run: string; type: string; data: unknown }

// Run snapshots include stage history, gates, logical tasks and all attempts.
// Saving the cursor and emitting its transition share a single WAL transaction.
export class Store {
  db: DatabaseSync
  bus = new EventEmitter().setMaxListeners(0)
  health = {} as Record<Provider, Health>
  constructor(file = resolve(temp, 'orca.sqlite')) {
    mkdirSync(temp, { recursive: true })
    this.db = new DatabaseSync(file)
    this.db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;' +
        'CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, body TEXT NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, body TEXT NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS providers(name TEXT PRIMARY KEY, body TEXT NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER, run TEXT, type TEXT, data TEXT);' +
        'CREATE INDEX IF NOT EXISTS replay ON events(run,seq)',
    )
    for (const p of names) {
      const row = this.db.prepare('SELECT body FROM providers WHERE name=?').get(p)
      this.health[p] = row
        ? JSON.parse(String(row.body))
        : { available: false, detail: 'Unchecked', failures: 0, strikes: 0, cooldown_until: 0 }
    }
  }
  all(): Run[] {
    return this.db
      .prepare('SELECT body FROM runs ORDER BY rowid DESC')
      .all()
      .map((r) => JSON.parse(String(r.body)))
  }
  workspaces(): Workspace[] {
    return this.db
      .prepare('SELECT body FROM workspaces ORDER BY rowid')
      .all()
      .map((r) => JSON.parse(String(r.body)))
  }
  saveWorkspace(w: Workspace) {
    this.db
      .prepare('INSERT INTO workspaces VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(w.id, JSON.stringify(w))
  }
  saveRun(run: Run) {
    this.db
      .prepare('INSERT INTO runs VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(run.id, JSON.stringify(run))
  }
  record(run: Run | undefined, type: string, data: unknown, save = true) {
    const time = Date.now()
    const id = run?.id ?? ''
    let seq: number
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (run && save) {
        run.updated = Math.max(time, run.updated + 1)
        this.saveRun(run)
      }
      if (save) {
        const stmt = this.db.prepare('INSERT OR REPLACE INTO providers VALUES (?,?)')
        for (const p of names) stmt.run(p, JSON.stringify(this.health[p]))
      }
      seq = Number(
        this.db
          .prepare('INSERT INTO events(time,run,type,data) VALUES (?,?,?,?)')
          .run(time, id, type, JSON.stringify(data)).lastInsertRowid,
      )
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    this.bus.emit('event', { seq, time, run: id, type, data })
  }
  latestSeq(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get() as { seq: number }
    return Number(row?.seq ?? 0)
  }
  replay(after: number, id = ''): Event[] {
    const rows = id
      ? this.db.prepare('SELECT * FROM events WHERE run=? AND seq>? ORDER BY seq LIMIT 500').all(id, after)
      : this.db.prepare('SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT 500').all(after)
    return rows.map((r) => ({ ...r, data: JSON.parse(String(r.data)) }) as Event)
  }
}
