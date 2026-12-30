---
name: recalibrate-routes
description: Recalibrate Orca's default multi-agent routing table, 3 presets (efficiency, max_power, burst_saver), and reasoning effort allocations when new CLI models launch or old models retire in agy, claude, or codex. Triggers: 新模型, 重新分配路由, recalibrate routes, update model presets, 思考强度, route optimization, orca audit.
---

# Recalibrate Orca Routes & Presets

Follow this 5-phase SOP whenever a new model launches in `agy`, `claude`, or `codex`, an existing model is retired, or subscription quota rules change.

Read [references/methodology-and-literature.md](references/methodology-and-literature.md) before finalizing allocations so every choice stays grounded in empirical scaling curves, overthinking failure modes, and monthly-subscription quota math.

## Phase 1: Refresh & Audit Live CLI Catalogs

1. Run live discovery when online/unsandboxed so `.temp/orca.sqlite` reflects current CLI catalogs and 5h/weekly quotas:
   ```powershell
   pnpm orca audit --refresh
   ```
   If working offline or sandboxed, inspect the cached SQLite snapshot:
   ```powershell
   node src/cli.ts audit
   ```
2. Record these four sections from the JSON output:
   - `unroutedModels`: new candidate models present in the CLI catalog that are missing from `active` or `preset:efficiency` (ignore legacy models or entries with `flaggedAutonomous: true` unless explicitly investigating them).
   - `issues`: retired slugs (`unknown_model`), invalid effort tiers (`unsupported_effort`), banned modes (`forbidden_autonomous_mode`), and 180s control-stage risks (`control_timeout_risk`).
   - `summary.primaryByProvider`: verify 3-provider balance across the 15 routes (target ~5 / 5 / 5).
   - `summary.bareFallbackSlots`: must be `0` after recalibration.

## Phase 2: Parallel Subagent Research

Launch two `research` subagents in parallel (respecting the repo file boundary — never access files outside the workspace; use `search_web` freely):

1. **Model Capability & Benchmark Researcher**:
   - Pass the exact `catalogs` JSON from Phase 1 (every `id`, `label`, `description`, `efforts`, `defaultEffort`, `isDefault`).
   - Require rankings per provider across: SWE-bench Verified/Pro, Terminal-Bench, FrontierCode, LiveCodeBench, WebDev Arena, Vals Code Migration, and AA Coding/Intelligence Index.
   - Require latency/throughput (TTFT, tok/s), context cliffs (e.g., 272K vs 1M), and reasoning style (pruned fast CoT vs exhaustive unpruned verification).
   - Require explicit identification of any composite/meta-orchestrator or internal subagent-spawning modes that would conflict with Orca.
2. **Subscription Quota & Effort Economist**:
   - Evaluate flat-rate monthly subscriptions (abundant weekly limit, binding **5-hour rolling burst windows**).
   - Check subscription quota parity vs API rate cards (watch for subscription multiplier boosts where a flagship model costs nearly the same 5h messages as a mid-tier model at `low`/`medium`).
   - Map separate quota pools (e.g., `agy` `gemini-*` vs `3p-*` Claude/GPT buckets), native `defaultEffort`, and per-turn burn multipliers across effort tiers.
   - Verify whether new reasoning tiers introduce inverse scaling, analysis paralysis, or rogue scope invention on bounded/JSON tasks.

## Phase 3: Apply Scientific Allocation Rules

Assign all **15 routes** (`intake`, `plan`, `review`, `fast`, plus all 11 worker `kinds`) across all **3 presets** (`efficiency`, `max_power`, `burst_saver`):

1. **Zero bare slots & zero duplicate providers**:
   - Every primary and fallback entry MUST explicitly specify `provider:model@effort` (`bareFallbackSlots === 0`).
   - Each route array must contain unique providers (`agy`, `claude`, `codex` at most once per array).
2. **Banned autonomous modes**:
   - Never route `ultra` (internal subagent spawning), `persistent` (24h autonomous loop), or `*orchestrator*` (double-orchestration conflict).
   - Never put `max` in automated static routes; reserve it for manual user escalation.
3. **180s Control-Stage Timeout Safety (`controlTimeoutMs = 180000`)**:
   - `intake`: fast workhorse at `<= high`, or flagship at `<= medium` (prevents scope invention and rogue requirements).
   - `plan`: `high` in `efficiency` / `burst_saver` (`xhigh` allowed only in `max_power`).
   - `review`: **strictly `<= high` in ALL presets**, leaving >= 90s headroom for `pnpm test` / `pnpm check` execution and preserving `crossReview: true` heterogeneous judging.
4. **20m Worker Effort Tiers (`workerTimeoutMs = 1200000`)**:
   - Right-of-elbow (`@xhigh` in `efficiency`): only `architecture` and `complex_debug` (few tool turns, high blast radius / abductive branching).
   - Pareto elbow (`@high` in `efficiency`): `implement`, `bugfix`, `refactor`, `large_context`, `frontend_ui`.
   - Bounded/tool-grounded (`@medium` in `efficiency`): `fast`, `test_write`, `script`, `research`.
   - Prose (`@low`–`@medium` in `efficiency`): `docs`.
5. **3-Provider 5h Burst Balancing & Preset Calibration**:
   - Keep `efficiency` primary ownership near `{ agy: 5, claude: 5, codex: 5 }` (discovery/UI/docs/intake on `agy`, plan/review/architecture/debug/refactor on `claude`, fast/implement/bugfix/test/script on `codex`).
   - Preset guard thresholds: `efficiency` `burstGuardPct: 10`, `max_power` `burstGuardPct: 0`, `burst_saver` `burstGuardPct: 20`.
   - Keep provider global defaults aligned with `high` (never `xhigh`) in `efficiency` so unpinned overrides never spike burst burn.

## Phase 4: Synchronize Codebase & Config

Update these exact files (preserving CRLF `\r\n` endings on Windows 11):

1. `src/model.ts`: update `presets.efficiency`, `presets.max_power`, and `presets.burst_saver` (`providerDefaults`, `burstGuardPct`, and all 15 `routes`).
2. `orchestrator.config.json`: materialize the new `efficiency` preset while preserving user-local settings (`port`, `autoMerge`, `allowFullAuto`, `permission`, `providers[*].{enabled,command,allowApiKey}`).
3. `web/app.js`: update `restrictedEfforts` if any provider introduces a new subagent-spawning or continuous-loop effort tier.
4. `src/routing.ts`: update `auditModelCatalog` forbidden-mode checks if any new dangerous effort/model pattern appears.
5. `tests/engine.test.ts` (and `tests/runtime.test.ts` if catalog shapes change): update default route/preset assertions and `auditModelCatalog` baseline expectations.
6. `.agents/skills/recalibrate-routes/references/methodology-and-literature.md`: append/refresh the Calibration Baseline table in Section 4 with the new release date and rationale.

## Phase 5: Verify & Reload

1. Confirm zero audit drift:
   ```powershell
   node src/cli.ts audit
   ```
   Assert `issues` is `[]`, `summary.bareFallbackSlots` is `0`, and `summary.primaryByProvider` is balanced.
2. Verify CRLF line endings (no bare `\n`) across every modified file.
3. Run syntax, typecheck, and test verification:
   ```powershell
   node --check web/app.js
   ```
   ```powershell
   pnpm check
   ```
   ```powershell
   pnpm test
   ```
   *(If the Windows `taskkill` process-tree test fails inside a restricted sandbox, rerun that single test outside the sandbox.)*
4. Reload the live daemon so running UI/CLI picks up the new routes immediately:
   ```powershell
   pnpm orca restart
   ```
