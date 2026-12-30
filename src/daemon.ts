import { config } from './model.ts'
import { Store } from './store.ts'
import { Engine } from './engine.ts'
import { CliAdapter } from './adapters.ts'
import { controlServer } from './server.ts'

let app: ReturnType<typeof controlServer>
async function boot() {
  const cfg = config()
  app = controlServer(new Engine(new Store(), cfg, new CliAdapter(cfg)), boot)
  await app.listen()
  console.log('Orca listening at http://127.0.0.1:' + cfg.port)
}
process.once('SIGINT', () => app.shutdown())
process.once('SIGTERM', () => app.shutdown())
await boot()
