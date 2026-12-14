# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Enterprise-Grade AI Reviewer — a GitHub Action that runs multiple LLM models in parallel as independent "scanners" to review PR diffs, then uses a separate "judge" model to aggregate and deduplicate findings. Supports two output modes: `summary` (single PR comment) and `inline` (per-line review comments on the diff). Uses OpenRouter as the LLM gateway.

## Commands

```bash
npm run build          # ncc bundles src/index.ts directly → dist/ (index.js, index.js.map, licenses.txt only)
npm run build:tsc      # TypeScript compile only (emits to build/, gitignored)
npm run dev            # Run with tsx (requires INPUT_* env vars)
npm run start          # Run bundled dist/index.js
npm run lint           # ESLint (flat config: eslint.config.js, typescript-eslint recommended)
npm run typecheck      # tsc --noEmit
npm run test           # Vitest (run once)
npm run test:watch     # Vitest (watch mode)
```

## Development Workflow

- Requires Node >=24 (action runtime is `node24`; the CI/release workflows run Node 24)
- `dist/index.js` is committed to the repo (GitHub Actions runs it directly). After any source change, run `npm run build` and commit the updated `dist/` alongside your source changes.
- To test locally: export `INPUT_OPENROUTER-API-KEY`, `INPUT_GITHUB-TOKEN`, `INPUT_SCANNER-MODELS`, `INPUT_JUDGE-MODEL`, `GITHUB_REPOSITORY`, and `PR_NUMBER` (or `GITHUB_REF_NAME`) as environment variables, then `npm run dev`.

## Architecture

```
PR Trigger → Diff Normalization → Parallel Scanners → Judge Aggregation → Output (summary comment OR inline review)
```

**Entry point**: `src/index.ts` — parses GitHub Action inputs, orchestrates the full pipeline, handles fallback error comments.

### Core Modules

- **`src/github/diff.ts`** — Fetches PR files via Octokit, normalizes and truncates diffs (max_files, max_chars). Breaks at file boundaries to avoid mid-diff cuts. Also exports `parseDiffHunks()` and `isLineInDiff()` for inline mode hunk validation.
- **`src/github/comments.ts`** — Summary mode: creates/updates a single PR comment via HTML marker. Inline mode: `postInlineReview()` validates findings against diff hunks, posts matched findings as `octokit.pulls.createReview()` comments, unmatched findings go to review body. Falls back to summary if no findings match.
- **`src/openrouter/client.ts`** — HTTP client for OpenRouter API with exponential backoff retry (1s, 2s, 4s) on 429/5xx. No retry on 400 — except a 400 on a body carrying `reasoning`, which is retried without it. `CallOptions` (v0.6) adds `reasoning: { effort }` (scanner/judge effort inputs), `provider: { sort, allow_fallbacks: true }` and `emptyRetryEffort` (empty-retry effort cap: scanners default `low`, both judge calls `JUDGE_EMPTY_RETRY_EFFORT` = `medium`). The judge scan runs on a `judgeScanConfig` carrying all judge settings. Empty retries double `max_tokens` (cap 16000, never shrink below the configured value) and lower the effort — they never send `reasoning.exclude` (v0.7: it doesn't reduce reasoning, only hides the diagnostic text). Timeout (AbortError) retries are capped separately from the attempt budget at `DEFAULT_MAX_TIMEOUT_RETRIES` = 1 for every call (v0.6.1); `CallOptions.maxTimeoutRetries` overrides it. Never set `require_parameters`; only `content` is parsed, never `reasoning`.
  - **v0.7 timing**: the per-attempt abort timer must stay armed through the body read (`response.json()`/`text()`) — OpenRouter sends keep-alive whitespace, so headers arrive at once and generation happens during the body read. `CallOptions.totalTimeoutMs` is a wall-clock budget over all attempts + backoff (attempt timeout = min(`timeoutMs`, remaining); budget exhaustion → `OpenRouterTimeBudgetError`, never retried). v0.7.1: with a budget, an empty retry is skipped (same error, with a `detail`) when `attemptDuration × nextMaxTokens / completionTokens + backoff` exceeds the remaining budget. The 4-attempt limit is deliberate — later empty retries do recover calls; the budget bounds the cost.
  - **v0.7 accounting**: `tokensUsed` sums every attempt that returned a body; thrown errors carry the count, read it with `getTokensUsed(error)` (scanner/judge failure paths use it). A 200 carrying only an `error` body is an `OpenRouterHttpError` with the embedded code. Empty + `stop` is a legitimate empty completion only when neither reasoning text nor `usage.completion_tokens_details.reasoning_tokens` shows reasoning.
- **`src/review/scanner.ts`** — Runs all scanner models in parallel via `Promise.all()`. Each scanner sees only the diff, never other scanners' output. SKIPPED only on an exact `NO_FINDINGS` or an intentionally empty completion (`finish_reason: stop`); empty-via-truncation is FAILED. `runScanners` returns `{ results, coverage }` and runs an automatic rescue pass for roles with zero successful scanners (`rescue-models` input, else fastest successful model). `runJudgeScan` makes the judge model's own isolated scan (result model `judge-scan:<model>`) — the aggregation judge stays a pure verifier and never sees its own findings as privileged. v0.7: `ScannerConfig.totalTimeoutMs` (`scanner-timeout-ms`) bounds every scanner call — a budget-exhausted scanner is plain FAILED, so verdict fail-closed rules cover it; OK results with `finish_reason=length` carry `truncated: true`; results from a retry after an empty response carry `afterEmptyRetry: true` (v0.7.1 — flagged in Sources; `classifyScannerPool().skippedAfterRetry` names them in the all-clear verdict, which stays APPROVE); `startScannerHeartbeat()` (started/stopped in `index.ts` around the scanner phase) logs in-flight calls every 30 s; the judge scan's `maxTokens` is raised to `JUDGE_SCAN_MIN_MAX_TOKENS` (16000) in `index.ts`.
- **`src/review/judge.ts`** — Aggregates scanner results. Summary mode: free-form text. Inline mode: instructs judge to output JSON `InlineFinding[]`, parses with `parseInlineFindings()` (strips markdown fences, validates fields). JSON parse failure → `findings: undefined` → triggers summary fallback. Refuses (`success: false`, no model call) on a pool without usable output — `index.ts` classifies the pool first (see `verdict.ts`).
- **`src/review/verdict.ts`** — v0.5.3 pool classification, run in `index.ts` between the `min-successful-scanners` gate and the judge. `classifyScannerPool()` → `findings` (judge runs; FAILED scanners are stamped on the verdict headline via `formatDegradedSuffix()` + `appendDegradedSuffix()`), `all-clear` (deterministic APPROVE text, judge not called), `incomplete` (deterministic INCOMPLETE text, action exits 1). `hasUsableOutput()` lives here; the judge prompt builders throw on a pool without usable output — there is no "review could not be completed" prompt any more. Verdict texts are tr/en (default tr).
- **`src/review/prompts.ts`** — Centralized prompt templates. Language-aware (tr/en). Scanner prompts are role-specialized (v0.4: `security`/`logic`/`performance`/`general` via `ScannerRole`) with a shared evidence-format block and the `NO_FINDINGS` sentinel; prompts must stay language/framework-agnostic. Untrusted content (diff, scanner reviews, PR context) is wrapped in escaped `<diff>`/`<scanner_review>`/`<pr_context>` delimiters. Inline mode has separate `buildJudgeSystemPromptInline`/`buildJudgeUserPromptInline` that request structured JSON output; the summary judge emits a four-section structure (Verdict / Findings / Impacted Flows / Manual Verification Checklist). Scanner prompts are unchanged across modes.
- **`src/utils/logger.ts`** — Structured logger with levels (debug/info/warn/error), JSON context, `timed()`/`timedAsync()` helpers. Controlled by `LOG_LEVEL` env var.

### Gotchas

- **Import extensions**: All imports must use `.js` extensions (NodeNext module resolution)
- **Input env vars preserve hyphens**: `github-token` → `INPUT_GITHUB-TOKEN`, not `INPUT_GITHUB_TOKEN`
- **Rebuild dist before committing**: `dist/index.js` is bundled with `@vercel/ncc` and committed — stale bundles break the action. CI enforces this with a dist-drift gate (`git diff --exit-code dist/` after a fresh build), so a PR with a stale bundle fails CI.
- **`auto-select-models` not implemented**: Setting it to `true` throws immediately (MVP limitation)
- **Strict TS**: `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess` are enabled — use `undefined` checks on indexed access
- **Mocking the client in tests**: `vi.mock('../openrouter/client.js', …)` must spread `importOriginal()` and override only `callOpenRouter` — the scanner/judge failure paths call the real `getTokensUsed`
- **Minimal runtime dependencies**: official `@octokit` packages only (`@octokit/rest` + `plugin-retry` + `plugin-throttling`, composed in `src/github/client.ts`) — do not add runtime dependencies outside the `@octokit` family

### Configuration

All configuration comes from GitHub Action inputs (defined in `action.yml`), read as `INPUT_*` environment variables. Default language is Turkish (`tr`). Default `review-mode` is `summary`. Token defaults (v0.6, sized for reasoning budgets): scanner 8000, judge 32000; `timeout-ms` 600000 (per attempt). Time budgets (v0.7): `scanner-timeout-ms` 600000 (per scanner call, retries included), `judge-timeout-ms` 1200000 (aggregation call).

## Release Workflow

Push the fixed version tag from an up-to-date `main`; `.github/workflows/release.yml` does the rest:

```bash
git tag v0.X.Y && git push origin v0.X.Y   # no force — fixed tags are never overwritten
```

The workflow rebuilds and fails if the tagged commit's `dist/` is stale, force-moves the floating `latest` and major (`v0`) tags to the new release, and creates the GitHub Release with generated notes. Do **not** move `latest`/`v0` by hand — it races the workflow.

- **Fixed tags** (`v0.1.0`, `v0.2.0`, `v0.3.0`, …) are never moved — they stay for rollback and changelog purposes.
- Before tagging: bump `package.json`, add the `CHANGELOG.md` entry, and run `npm run build` with `dist/` committed (CI's dist-drift gate enforces this on the PR).
- After tagging: check the Release run succeeded and that `git ls-remote --tags origin` shows `latest`, `v0` and `v0.X.Y` on the same commit.

## Code Conventions

- camelCase for variables/functions, PascalCase for types/interfaces
- Explicit type annotations on function signatures
- Error handling: try-catch with structured logging, fallback comment posting on failure
- All inter-module types are co-located with their module and re-exported
