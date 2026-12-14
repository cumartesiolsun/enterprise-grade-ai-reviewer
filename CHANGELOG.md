# Changelog

All notable changes to this project are documented here. Versions follow the
fixed release tags (`v0.X.Y`); the floating `latest` / `v0` tags point at the
newest one.

## v0.7.1

Follow-up from the first v0.7.0 production run (11.5 min, down from 22+ and
unfinished): the judge still waited ~6.5 minutes for one retry that could not
have finished within its budget.

### Changed
- **Empty-content retries that cannot finish in time are skipped.** When a
  call has a time budget (`scanner-timeout-ms`, `judge-timeout-ms`), the empty
  attempt's throughput (completion tokens ÷ duration) estimates how long the
  retry's full `max_tokens` would take. If that plus the backoff exceeds the
  remaining budget, the call fails right away with
  `OpenRouter call hit its total timeout (…ms) after N attempts: a retry at
  16000 max_tokens would need ~443s at the observed ~36.2 tokens/s, but only
  379s remain; last error: …` instead of running into the budget. In the
  triggering run, xiaomi's 8000 empty tokens took 221s; its 16000-token retry
  (~443s) could not fit the 378s left, and the judge waited for it. Calls
  without a budget, and retries that fit, behave as before.

### Added
- **Results from a reduced-effort retry are marked.** A scanner result produced
  by a retry after an empty response (reasoning effort lowered) carries
  `afterEmptyRetry`: Sources shows `… ⚠️ after an empty-response retry at reduced
  reasoning effort`, the step summary `(after empty-response retry)`. A
  `NO_FINDINGS` given that way is weaker evidence than a first-attempt one —
  in the triggering run two security/logic scanners answered `NO_FINDINGS`
  seconds after an empty first attempt.
- **The all-clear verdict names them.** APPROVE stays APPROVE, but when some of
  its `NO_FINDINGS` came from such a retry the verdict lists those models
  (tr/en).

## v0.7.0

A slow or looping scanner can no longer hold the review back: every call is now
bounded end-to-end. Triggered by a run where 9 of 10 scanner calls had finished
after ~7 minutes but the judge never started, because one model kept returning
empty 16000-token responses (each attempt 4–7 minutes) — 22+ minutes and counting.

### Fixed
- **`timeout-ms` now covers the response body.** OpenRouter sends keep-alive
  whitespace while a non-streaming call is in progress, so the response headers
  arrive at once and the model generates while the body is read. The abort
  timer used to be cleared as soon as the headers arrived, so a slow generation
  was never timed out — the "abandoned after ~20 minutes" bound described for
  v0.6.1 did not hold. The timer now stays armed until the JSON (or the error
  text of a non-2xx response) is fully read.
- **Empty-response retries no longer send `reasoning.exclude: true`.** It never
  reduced reasoning — OpenRouter still generates and bills the tokens — it only
  hid the reasoning text. That text is the evidence separating a
  reasoning-exhausted empty response from a legitimate empty completion, and
  hiding it made every retry log read `reasoning=absent`. Retries keep the
  doubled budget and the lowered effort.
- **Empty content + `finish_reason: stop` counts as a legitimate empty
  completion only without reasoning**, now also checked through
  `usage.completion_tokens_details.reasoning_tokens`. Previously a retry with
  hidden reasoning could pass as "nothing to report" (SKIPPED). The empty-response
  error message carries `reasoning_tokens=N` when the usage reports it.
- **A 200 whose body carries only an `error` object** (a provider failure after
  OpenRouter sent the headers) is classified by its embedded code — 429/5xx
  retried, other codes fail fast — instead of being retried as an "empty response".
- **Token accounting counts every attempt.** Empty responses before a
  successful retry, and every attempt of a call that ultimately failed, were
  reported as 0 tokens; per-scanner tokens, the judge's tokens and the
  `total-tokens` output now sum the usage of every attempt that returned a body.

### Added
- **`scanner-timeout-ms`** (default `600000`): wall-clock budget for one scanner
  call — regular scanners, rescue pass and judge scan — covering every attempt,
  body read and backoff. Attempt timeouts shrink to the remaining budget, and no
  retry starts when the budget cannot fit its backoff. A scanner that runs out is
  FAILED (`OpenRouter call hit its total timeout (…ms) after N attempts; last
  error: …`) and the fail-closed rules apply unchanged: findings → judge runs
  with `⚠️ DEGRADED`; no findings → INCOMPLETE + exit 1. Since all scanners start
  together, this bounds the main scanner phase.
- **`judge-timeout-ms`** (default `1200000`): the same budget for the
  aggregation judge call (20 min keeps room for the one timeout retry v0.6.0
  allowed). Running out fails the action, like any judge failure.
- **Scanner progress heartbeat**: every 30 s the log prints
  `Scanner progress {"pending": ["model (role, 420s)"]}` while scanner calls
  are in flight.
- **Model-named retry warnings**: every retry warning now carries `model`,
  `attempt`/`maxAttempts`, `attemptDurationMs`, `elapsedMs`, `remainingBudgetMs`
  (when budgeted), and for empty retries `nextReasoningEffort`.
- **Truncated scanner outputs are flagged**: an OK result that stopped at its
  token limit keeps its findings but shows `✅ OK ⚠️ truncated (…)` in Sources
  and `OK (truncated)` in the step summary.

### Changed
- **The judge scan starts at `max(max-tokens-scanner, 16000)` tokens.** It runs
  at the judge's (`high`) effort, which reserves ≈80% of `max_tokens` for
  reasoning on budget-based models: on the 8000 scanner default only ≈1600
  tokens were left for the review, so its first attempt routinely came back
  empty and the retry grew the budget to 16000 anyway.

### Deliberately unchanged
- **The attempt limit stays at 4, empty retries included.** In the triggering
  run, of the 7 calls whose first attempt came back empty, 1 succeeded on the
  2nd attempt, 2 on the 3rd and 1 on the 4th — capping empty retries at one would
  have failed 3 of them. The time budget bounds the cost instead.
- **Scanners are not cut early once every role is covered.** A fixed budget is
  predictable and keeps the findings of slow-but-working scanners; lower
  `scanner-timeout-ms` for faster feedback.

### Upgrade notes
- At the defaults the scanner phase is capped at 10 minutes (another 10 only
  when a rescue or fallback judge scan runs) and the judge at 20. Lower
  `scanner-timeout-ms` (e.g. `300000`) for faster feedback on large PRs.
- Expect `total-tokens` to rise: it now reports every billed attempt.

## v0.6.1

### Changed
- **Scanner calls retry a timeout at most once**, the same as judge calls
  since v0.6.0. This covers regular scanners and the rescue pass. At the
  default `timeout-ms` (600000) a scanner stuck on timeouts is now abandoned
  after ~20 minutes instead of up to ~40. The limit counts timeouts
  (`AbortError`) only: empty-response, 429/5xx and network-error retries keep
  the full budget of 3 retries.
- The one-retry limit is now the client default (`DEFAULT_MAX_TIMEOUT_RETRIES`)
  instead of a judge-only setting; `CallOptions.maxTimeoutRetries` remains as
  a per-call override.

## v0.6.0

### Added
- `judge-reasoning-effort` input (default `high`): sent as OpenRouter
  `reasoning: { effort }` on the aggregation judge call **and** the judge scan.
- `scanner-reasoning-effort` input (default `medium`): sent as
  `reasoning: { effort }` on every regular scanner call and the rescue pass.
- `judge-provider-sort` input (default `price`; also `throughput`, `latency`):
  sent as `provider: { sort, allow_fallbacks: true }` on both judge calls
  (aggregation and judge scan). An explicitly empty value sends no `provider`
  block.
- Effort and provider-sort values are validated at startup
  (`none|low|medium|high|xhigh` / `price|throughput|latency`, case-insensitive);
  an invalid value fails the action with a message listing the valid values.

### Changed
- **Token defaults raised to make room for reasoning:** `max-tokens-judge`
  4000 → **32000**, `max-tokens-scanner` 2000 → **8000**. Budget-based
  reasoning models (e.g. Anthropic via OpenRouter) reserve a share of
  `max_tokens` for reasoning (`high` = 80%, `medium` = 50%); with the old
  defaults the judge would have had ~800 tokens left for its answer. At the new
  defaults that is ≈6400 (judge, `high`) and ≈4000 (scanner, `medium`).
- Request bodies now carry `reasoning` from the first attempt (previously only
  on retries after an empty response). A 400 on any request carrying
  `reasoning` is retried without the field, so a provider that rejects the
  effort parameter never fails the review. `provider.require_parameters` is
  never set.
- **`timeout-ms` default raised** 180000 → **600000** (10 minutes) so
  reasoning at the new token budgets fits in one attempt.
- **Judge calls retry a timeout at most once** (aggregation and judge scan),
  so a stuck judge call is abandoned after ~2 × `timeout-ms` instead of up to
  4 ×. Scanner calls keep the full retry budget. The limit counts timeouts
  only — empty-response, 429/5xx and network-error retries are unaffected.
- Empty-content retries lower the effort instead of always using `low`:
  judge calls (aggregation and judge scan) drop it at most to `medium`, scanner
  calls drop it to `low` as before; a lower configured effort is never raised
  and `none` stays `none`.

### Fixed
- Empty-content retries never shrink `max_tokens`: a configured budget above
  the 16000 doubling cap (such as the new 32000 judge default) is kept instead
  of being cut to 16000.

### Upgrade notes
- Workflows that pin `max-tokens-judge` / `max-tokens-scanner` to the old
  values keep them — lower the effort inputs along with them (or raise the
  budgets) to avoid `[TRUNCATED]` reviews on reasoning models.
- `max_tokens` is a ceiling, not a charge: cost follows tokens actually
  generated, but higher effort does generate more reasoning tokens and takes
  longer.
- Scanner calls can now wait up to 4 × 10 minutes on repeated timeouts. If
  your workflow sets a job-level `timeout-minutes`, make sure it leaves room
  for that, or pin a lower `timeout-ms`. *(Reduced to 2 × in v0.6.1.)*
- Only message `content` is parsed for findings; model `reasoning` output is
  never mixed into the review (unchanged, now covered by tests).

## v0.5.3
- Verdict classes: all-clear → deterministic APPROVE (no judge call); no
  findings + a failed scanner → INCOMPLETE and a failed run; `DEGRADED`
  headline when a findings run lost a scanner.

## v0.5.2
- Visible `[TRUNCATED]` marker when the judge hits `max-tokens-judge`.

## v0.5.1
- Action runtime migrated to `node24`; fail fast on `content_filter`.

## v0.5.0
- Empty-response recovery, automatic role rescue, always-on judge scan,
  coverage reporting, `min-successful-scanners` gate.

## v0.4.0
- Role-specialized scanners, evidence-based findings, structured judge output,
  PR context injection.

## v0.3.0
- Inline review mode and source model attribution.
