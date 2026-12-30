# Scientific Methodology, Literature & Calibration Baseline for Dove Routing

This reference captures the empirical evidence, mathematical model, per-route cognitive profiles, and provider-specific traps used to calibrate Dove's 15 routes and 3 presets (`efficiency`, `max_power`, `burst_saver`).

---

## 1. Empirical Literature & Scaling Laws (2024–2026)

| Study | Core Empirical Finding | Direct Dove Design Rule |
| :--- | :--- | :--- |
| **Snell et al. (ICLR 2025)** — *Scaling LLM Test-Time Compute Optimally can be More Effective than Scaling Model Parameters* (`arXiv:2408.03314`) | Test-time compute ROI is strictly regime-dependent. On easy/bounded tasks, heavy search degrades accuracy; on medium multi-step tasks, planning hits a high-ROI elbow; adaptive allocation yields **>4× compute efficiency** over uniform high-budget allocation. | Never apply a uniform global `xhigh` default. Match model tier + effort to each stage/task kind's branching complexity. |
| **Muennighoff et al. (2025)** — *s1: Simple test-time scaling* (`arXiv:2501.19393`) | Sequential thinking-token scaling improves accuracy logarithmically up to ~4×–6× base trace length, then flattens and exhibits **negative flips** (self-contradiction past natural convergence). | Stop static allocation at `high` (or `xhigh` for high-branching debugging/architecture); keep `max` manual-only. |
| **Cuadron et al. (2025)** — *The Danger of Overthinking: Examining the Reasoning-Action Dilemma in Agentic Tasks* (`arXiv:2502.08235`, 4,018 SWE-bench trajectories) | Excessive internal reasoning competes with grounded tool observations (`Read`, `Grep`, `pytest`, `git diff`), driving **Analysis Paralysis**, **Rogue Actions** (ungrounded edits/invented requirements), and **Premature Disengagement**. Curbing overthinking lifted SWE-bench resolution by **~30%** at **-43% compute**. | Lower effort on tool-grounded tasks (`research`, `test_write`, `script`, `fast`) and `intake`. Let workers verify via tools rather than ruminating internally. |
| **Gema et al. / Anthropic (2025)** — *Inverse Scaling in Test-Time Compute* (`arXiv:2507.14417`) | More thinking tokens actively hurt accuracy under distractors and strict constraints. Claude exhibits **distractor fixation**; OpenAI reasoning models exhibit **prompt-framing overfit**; all families exhibit spurious-correlation drift. | Keep `intake` strictly `<= medium` on flagships / `<= high` on fast models and `large_context` at `high` (never default `xhigh`). |
| **Chen et al. (2024)** — *Do NOT Think That Much for 2+3=?: On the Overthinking of o1-Like LLMs* (`arXiv:2412.21187`) | On bounded extraction, docs, and schema-constrained JSON tasks, models find the right answer in the first ~10–20% of thinking tokens; the remaining 80–90% is pure waste that erodes negative-constraint adherence. | Route `docs` to fast tiers at `low`/`medium` and keep `intake` concise so strict JSON and "no implementation steps" hold. |
| **Panickssery, Bowman, & Feng (NeurIPS 2024)** — *LLM Evaluators Recognize and Favor Their Own Generations* (`arXiv:2404.13076`) | Evaluators detect their own family's idiomatic patterns and systematically rubber-stamp same-family errors. | Keep `crossReview: true` and compute `writerPrimary()` over writer tasks only so read-only `research` cannot defeat cross-family review. |
| **Verga et al. (2024)** — *Replacing Judges with Juries (PoLL)* (`arXiv:2404.18796`) & multi-model review overlap studies | Single-family review captures ~40–64% of non-trivial defects; heterogeneous families (`Gemini` + `Claude` + `GPT`) exploit low Jaccard error overlap to reach ~75%+. | Maintain distinct provider families across `implement` (`codex`) -> `review` (`claude`) and `claude`-heavy runs -> `review` (`codex`), with `agy` as 3rd backup. |
| **Cemri et al. (2025)** — *Why Do Multi-Agent LLM Systems Fail? (MAST)* (`arXiv:2503.13657`, 1,600+ traces) | Failures cluster into Spec Disobedience (44%), Inter-Agent Misalignment (32%), and Verification Failures (24%, trusting prose over tests). | Pair sourced `intake` facts, disjoint `owned_paths` + sibling `contract`s in `plan`, and executable test checks inside `review`. |

---

## 2. Quantitative Monthly-Subscription Optimization Model

Under flat-rate monthly subscriptions for `agy`, `claude`, and `codex`:
- Marginal dollar cost per token is \$0.
- **Weekly quota** is usually abundant (slack constraint; e.g., 71%–84% remaining in Dec 2026 snapshot).
- **Binding constraints** are each provider's **5-hour rolling burst window** $B_{5\text{h}, p}$ and **hard wall-clock timeouts** ($T_{\text{ctrl}} = 180\text{s}$, $T_{\text{work}} = 1200\text{s}$).

### 2.1 First-Pass Velocity Objective
Optimize expected completed runs per wall-clock hour:

$$\max_{e} \; \mathcal{V}(e) = \frac{P_{\text{pass}}(e) \cdot \big(1 - P_{\text{timeout}}(e)\big)}{\mathbb{E}[T_{\text{stage}}(e)] + P_{\text{revise/repair}}(e) \cdot \mathbb{E}[T_{\text{retry}}(e)]}$$

Approximate per-turn output/thinking burn multipliers relative to `low`:

$$\mu(\text{low}) \approx 1.0\times, \quad \mu(\text{medium}) \approx 1.8\times, \quad \mu(\text{high}) \approx 3.2\times, \quad \mu(\text{xhigh}) \approx 7.5\times, \quad \mu(\text{max}) \approx 14\times$$

Because reasoning tokens are regenerated on **every tool-call turn**, stepping a bounded multi-turn worker from `high` (3.2×) to `xhigh` (7.5×) burns ~2.3× more 5h window and latency with $\Delta P_{\text{pass}} \le 0$ on most tasks.

### 2.2 Minimax 3-Provider 5-Hour Burst Load Balancing

$$\min_{\text{routes}, e} \; \max_{p \in \{\text{agy}, \text{claude}, \text{codex}\}} \frac{\sum_{j \in p} N_{\text{turns}}(j) \cdot \mu(e_j) \cdot \bar{C}_{\text{base}}(j)}{B_{5\text{h}, p}}$$

- Static balancing: split primary ownership ~5 / 5 / 5 across `agy`, `claude`, and `codex` so parallel DAG runs tap three independent 5h buckets.
- Dynamic protection (`src/routing.ts`):
  - **Hard 0% skip (`effectiveCooldownUntil`)**: if an active `fiveHour` or `weekly` window reports `remaining <= 0`, skip immediately until `resetAt` (15m TTL if `resetAt` absent) without spawning a failing CLI or consuming `maxHandoffs`.
  - **Soft burst guard (`burstGuardPct`)**: when the primary candidate's active `fiveHour` window falls to `<= burstGuardPct` (`10%` in `efficiency`, `20%` in `burst_saver`, `0%` in `max_power`), shift untagged auto-routes (`route:*`, `cross_review`, `planner`) to the next healthy provider with `reason: "burst_guard"`. Explicit `user`, `run`, `resume`, `repair`, `retry`, and `handoff` pins are never overridden.

### 2.3 Control-Stage 180s Wall-Clock Inequality
For Stage 4 `review` (which runs non-mutating tests inside the same `controlTimeoutMs = 180000` process budget):

$$T_{\text{think,pre}}(e) + T_{\text{test\_exec}} + T_{\text{think,post}}(e) < 180\text{s}$$

If `pnpm check` + `pnpm test` consumes 45–90s, only 90–135s remains for LLM turns. Therefore `review` effort is capped at `high` across **all** presets (including `max_power`).

---

## 3. Per-Route Cognitive Workload & Failure-Mode Matrix (All 15 Routes)

| Route Key | Group | Timeout & Mode | Branching Factor | Overthinking Failure Mode | Target Profile (`efficiency`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `intake` | Control | 180s · readonly JSON | Low | Rogue scope invention, unnecessary clarification gates, 180s timeout | Fast workhorse `@high` or flagship `@medium` |
| `plan` | Control | 180s · readonly JSON | High | Micro-task over-fragmentation (7–8 coupled nodes), timeout | Flagship architect `@high` (`xhigh` in `max_power` only) |
| `review` | Control | 180s · readonly + Bash JSON | Medium-High | Pedantic false `revise` loops, timeout during test runs | Cross-provider flagship `@high` (never `>= xhigh`) |
| `fast` | Control | 1200s · 1-file write | Low | Over-engineering a trivial 1-file edit; draining flagship 5h quota | Strong coder `@medium` |
| `architecture` | Architecture | 1200s · write | Very High | Under-thinking causes downstream DAG blast-radius flaws | Flagship architect `@xhigh` |
| `complex_debug` | Architecture | 1200s · write | Very High | Naive thrashing edit-test loops on races/state bugs | Flagship deep reasoner `@xhigh` (`fable` in `max_power`) |
| `refactor` | Architecture | 1200s · write | Medium-High | Unsolicited redesign outside `owned_paths` | Flagship coder `@high` |
| `implement` | Execution | 1200s · write | Medium | Plan already fixed contracts; `xhigh` wastes 2.3× quota/turn | Flagship coder `@high` |
| `bugfix` | Execution | 1200s · write | Medium | Test-grounded loop; `xhigh` slows convergence | Flagship coder `@high` |
| `test_write` | Execution | 1200s · write | Low-Medium | Brittle over-mocking; wasted quota | Strong coder `@medium` |
| `script` | Execution | 1200s · write | Low | Over-abstracted boilerplate for linear script | Strong coder `@medium` |
| `research` | Discovery | 1200s · readonly (`[]`) | Low-Medium | Analysis paralysis across 10–25 `Read`/`Grep` turns | Long-context coder `@medium` |
| `large_context` | Discovery | 1200s · read/write | Medium | Distractor fixation & KV-cache blowup at `xhigh` | 1M-context flagship `@high` |
| `frontend_ui` | Discovery | 1200s · write | Medium-High | Over-abstracted state management | Strong UI/multimodal flagship `@high` |
| `docs` | Discovery | 1200s · write | Low | Verbose hedged prose; 5× token waste | Fastest prose/coding tier `@low`–`@medium` |

---

## 4. Provider Quirks & Dec 2026 Calibration Baseline

*Snapshot audited from `.temp/dove.sqlite` on 2026-12-30 (`agy` 5h=38%/7d=71%, `codex` 5h=0%/7d=84%, `claude` live catalog loaded).*

### 4.1 Hard Bans (Checked by `auditModelCatalog`)
- **`agy`: `gemini-pro-orchestrator-neon` / `gemini-pro-orchestrator`** — internal two-tier meta-orchestrators conflict with Dove's own DAG planner, worktree isolation, and "never delegate" instruction.
- **`codex`: `ultra` effort** — spawns Codex internal subagents, breaking `owned_paths` isolation and multiplying 5h burn.
- **`codex`: `persistent` effort** — continuous up-to-24h autonomous loop, incompatible with Dove's 3m/20m timeouts.

### 4.2 Dec 2026 Model Decisions

| Provider | Model | Role & Rationale |
| :--- | :--- | :--- |
| `agy` | `gemini-4-neon` (`low..xhigh`, default `high`) | Best `agy` default: #1 AA Coding Agent Index (58.6), 1M context, ~32% lower Gemini-pool burn than Carbon. Primary for `research@medium`, `large_context@high`, `frontend_ui@high`. |
| `agy` | `gemini-helium` (`low..xhigh`, default `high`) | Fast workhorse (~244 tok/s, 54% fewer repeat file reads, ~0.35× Neon burn; supersedes `gemini-4-hydrogen`). Primary for `intake@high`, `docs@medium`, and fast/test/script fallbacks. |
| `agy` | `gemini-4-carbon` (`low..high`, default `medium`) | Unpruned exhaustive verification (no `xhigh`, ~1.5× Neon burn, slowest latency). Removed from `intake`; reserved for 20m `architecture` & `complex_debug` fallbacks. |
| `agy` | `gemini-4-hydrogen` / `claude-*-5-5` | Unrouted: Hydrogen superseded by Helium; 3P Claude 5.5 trails native Claude 5.6 (kept only as manual emergency 3P-bucket override). |
| `claude` | `opus` (`claude-opus-5-6`, `low..max`) | Best `claude` default: AA Index 65, Terminal-Bench 73.0%, #2 WebDev Arena (1,853), ~50% less 5h burn than Fable 5.2. Primary for `plan@high`, `review@high`, `refactor@high`, `architecture@xhigh`, `complex_debug@xhigh`. |
| `claude` | `sonnet` (`claude-sonnet-5-6`, `low..max`) | Fast (~123 tok/s, ~2× turns/5h vs Opus). Used on `intake`, `fast`, `research`, `test_write`, `script`, `docs` fallbacks and broadly in `burst_saver`. |
| `claude` | `fable` (`claude-fable-5-2`, `low..max`) | ~2.5× Opus 5h burn, trails Opus 5.6 on general coding/UI. Excluded from `efficiency`; assigned only to `max_power` `complex_debug@xhigh` and manual escalation. |
| `claude` | `haiku` (`claude-haiku-5-5`, `low..max`) | Unrouted: too shallow for repo invariants, DAG splitting, or diff review. |
| `codex` | `gpt-6.3-astra` (`low..persistent`, default `low`) | Best `codex` default: #1 WebDev Arena (~1,938), Vals Migration 89.6%. Dec 2026 3× subscription boost equalized 5h turn counts with `gpt-6.2-sol` at `low`/`medium`. Primary for `implement@high`, `bugfix@high`, `fast@medium`, `test_write@medium`, `script@medium`. |
| `codex` | `gpt-6.2-sol` (`low..ultra`, default `low`) | Fast streaming (~68 tok/s vs Astra ~39 tok/s). Used only at `@low` as `docs` fallback. |
| `codex` | `gpt-6.2-astra` / `gpt-6.1-terra` / `gpt-6-luna` | Unrouted: 6.2-astra strictly dominated (3× worse 5h quota); 6.1-terra is GUI/computer-use focused; 6-luna is underpowered for repo edits. |
