# Dove Harness

Run Claude Code, Codex and Antigravity CLI from one local Windows 11 console.
The browser and CLI share one daemon, one SQLite database and one event log.

## Start

Install Node.js 24, pnpm and Git. Sign in to at least one supported CLI with a subscription.
For parallel Git writes, use a repository with an initial commit and a configured Git identity.

~~~powershell
pnpm install --frozen-lockfile
pnpm dove start
pnpm dove doctor
~~~

Or double-click [start-dove.cmd](start-dove.cmd) on Windows 11 to start the daemon and open the web console in your default browser.

Open [the console](http://127.0.0.1:4789). Choose a workspace, describe the task and start the run.
The terminal can also start a run.

~~~powershell
pnpm dove run "Add a test for empty input" --workspace E:\work\demo --watch
pnpm dove list
pnpm dove status
~~~

Most commands start the daemon if needed. Status and stop leave a stopped daemon alone.
Use the daemon menu in the browser to reload configuration or stop the service.
After a full stop, use `pnpm dove start` to serve the page again.
Use `pnpm start` for a foreground daemon.

## Workspaces

- Click **New workspace**. Name it and browse to a local folder or paste its absolute path.
  Use **Add folder** for related projects. The first folder is the default.
- Choose **Primary folder** to start a run in a different folder. Intake, planning and review
  start there and receive a summary of each folder. Each task runs in one folder.
  A change spanning two folders needs separate tasks. Paths in a task are relative to its folder.
- Expand a workspace in **Runs** or use its **＋** to start a run there.
  Search by workspace, path or prompt. The browser remembers your last selection.
- The pencil edits a workspace for future runs. SQLite keeps each run's original folder list.
  Older runs and path-only CLI runs are grouped by their single directory.
  `pnpm dove workspaces` lists saved IDs. To use one, run
  `pnpm dove run "Check both projects" --workspace-id ID`.
  Add `--workspace DIR` to choose a primary folder from that workspace.

## Supervise a run

Copy the run ID from the console or terminal. Replace RUN and TASK below.
Use `--watch` in an interactive terminal to answer gates.
For long prompts, pipe UTF-8 text to `pnpm dove run` and attach a watcher separately.

~~~powershell
pnpm dove show RUN
pnpm dove watch RUN --afterSeq 0
pnpm dove models
pnpm dove config
pnpm dove preset efficiency
pnpm dove routes
pnpm dove audit --refresh
pnpm dove route fast codex:gpt-6.3-astra@medium claude:sonnet@medium agy:gemini-helium@high
pnpm dove assign RUN TASK --provider claude --model opus --effort xhigh
pnpm dove assign RUN --stage review --provider codex --model gpt-6.3-astra --effort high
pnpm dove gate RUN "Use the existing CSV format"
pnpm dove gate RUN approve
pnpm dove resume RUN TASK "Check the empty case too"
pnpm dove handoff RUN TASK "Finish the remaining checks" --provider claude
pnpm dove clear codex
pnpm dove abort RUN
~~~

- Intake can ask for clarification twice. Simple single-file work on fast path skips planning and plan confirmation using the dedicated `fast` route.
- Planning validates 1–8 tasks. Dependencies must exist and form a DAG.
  With `confirmPlan` enabled (or when risks/blockers exist), work pauses at approval so you can inspect and override each task's provider, model, and reasoning effort (plus Review). Answer with approve or reject.
- Workers default to workspace write access. Each retry creates a new attempt.
  A failed provider can cool down. The scheduler resumes at the earliest reset.
- Review prefers another provider. It can approve, request revision, hand off or escalate.
  Answer an escalation with a decision. Reject aborts the run.
- Follow up or hand off when workers are idle. This reopens review.
  Merged and cleaned worktrees are final.

## Inspect changes

~~~powershell
pnpm dove diff RUN
pnpm dove preflight RUN
pnpm dove merge RUN
pnpm dove cleanup RUN
~~~

Parallel Git writers get separate branches based on HEAD.
Commit any input changes the workers should see first.
Each worker commits its own paths locally. Dependent writers receive dependency commits from the same repository.
Preflight uses Git merge-tree and temporary commit objects. It leaves the target branch and files unchanged.
Merge needs a clean target and unchanged reviewed trees. Resolve conflicts before retrying.
For multiple repositories, Dove checks every target before merging. Each repository advances separately.
If a merge is interrupted, check each repository before retrying.
At merge confirmation, choose merge, skip or reject. Skip keeps the branches for later.
Cleanup removes clean worktrees and deletes merged temporary branches. Unmerged branches remain.

Single writers run in place. Without worktrees, overlapping path prefixes and wildcards serialize.
Non-Git reports use file size and modification time within owned paths.
Path locks coordinate workers. They cannot contain an uncooperative process.
Abort stops execution. Existing edits remain on disk.

## Configure

Edit [orchestrator.config.json](orchestrator.config.json). Run `pnpm dove restart` to reload.
After changing the port, stop the daemon from the existing console and start it again.

- Use --profile efficiency|max_power|burst_saver, --fast or --no-fast, --confirm-plan or --no-confirm-plan, --provider agy|claude|codex, --model ID, --effort LEVEL and --permission readonly|workspace_write|full_auto per run.
  Full automation requires allowFullAuto in the configuration.
- Switch presets anytime via the Web Config page (`Efficiency`, `Max Power`, `Burst Saver`) or `pnpm dove preset [NAME]`.
  `burstGuardPct` (default `10` in `efficiency`) shifts untagged auto-routes to the next healthy provider when the active 5-hour window drops to or below the threshold; exhausted (`0%`) quota windows are skipped immediately until `resetAt`.
- Override provider command, default model, reasoning effort, enabled or allowApiKey under providers (or in the Web Config page, which fetches live model catalogs from each CLI and provides an inline zero-modal route matrix).
  By default, the four API key variables in the spec are stripped.
  Opting in only passes through that provider's variables. Check the CLI's own account and billing settings.
- All 15 routes (`intake`, `plan`, `review`, `fast`, and all 11 task kinds) are materialized explicitly in `orchestrator.config.json` using `provider` or `provider:model@effort` entries. Unconfigured minimal configs fall back via `routeGroup` (and `fast` falls back to `implement`).
- When new CLI models launch or old models retire, run `pnpm dove audit --refresh` (or `node src/cli.ts audit` offline) to detect unrouted models, unsupported efforts, banned autonomous modes, and 180s control-stage risks. Follow the reusable recalibration workflow in [.agents/skills/recalibrate-routes/SKILL.md](.agents/skills/recalibrate-routes/SKILL.md).
- Windows npm shims resolve to the JS entry point. Prompts go through UTF-8 stdin.
  The installed agy build uses -p= with stream-json input and output. Resume uses --resume.
  Codex uses exec resume. Claude uses --resume.
- The daemon binds to 127.0.0.1. Use it only with trusted local users and workspaces.
  Provider CLIs receive task context, selected file changes and prompts.
  SQLite stores run details, session IDs and stream events in .temp/dove.sqlite.
  Schema files and worktrees live under .temp. Keep that directory private.

## Check the implementation

~~~powershell
pnpm check
pnpm test
~~~

Tests use mock providers, local Git fixtures, a loopback HTTP server and disposable child processes.
They do not send model requests. Tests and runtime data stay under .temp.

GET /api/events?run=RUN&afterSeq=SEQ replays the event stream.
EventSource reconnects with Last-Event-ID. POST requests require the X-Dove header set to 1.
