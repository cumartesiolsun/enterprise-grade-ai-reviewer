/**
 * Action input parsing and validation.
 *
 * All functions are pure over an env record (callers pass process.env),
 * which keeps them fully unit-testable without mutating global state.
 */

import type { ReviewMode } from './review/judge.js';
import { REASONING_EFFORTS } from './openrouter/client.js';
import type { ProviderSort, ReasoningEffort } from './openrouter/client.js';
import type { ScannerRole } from './review/prompts.js';

/**
 * When the judge model also runs a scan of its own.
 * - 'always': one extra scan on every run, in parallel with regular scanners
 * - 'fallback': only when a role is still uncovered after rescue or no scanner succeeded
 * - 'off': never
 */
export type JudgeScanMode = 'always' | 'fallback' | 'off';

/** Valid values for the judge-scan input. */
export const VALID_JUDGE_SCAN_MODES: readonly JudgeScanMode[] = [
  'always',
  'fallback',
  'off',
];

/** Valid values for the judge-reasoning-effort / scanner-reasoning-effort inputs. */
export const VALID_REASONING_EFFORTS: readonly ReasoningEffort[] = REASONING_EFFORTS;

/** Valid values for the judge-provider-sort input. */
export const VALID_PROVIDER_SORTS: readonly ProviderSort[] = [
  'price',
  'throughput',
  'latency',
];

/**
 * Action inputs from environment
 */
export interface ActionInputs {
  openrouterApiKey: string;
  githubToken: string;
  baseUrl: string;
  scannerModels: string[];
  /** Resolved scanner roles, index-aligned with scannerModels. */
  scannerRoles: ScannerRole[];
  /** Models for the automatic rescue pass; empty means "reuse the fastest successful model". */
  rescueModels: string[];
  judgeModel: string;
  /** When the judge model also runs a scan of its own. */
  judgeScan: JudgeScanMode;
  /** Scanner role used for the judge scan. */
  judgeScanRole: ScannerRole;
  /** Model used for the judge scan; already resolved (defaults to judgeModel). */
  judgeScanModel: string;
  /** Reasoning effort for the aggregation judge and the judge scan. */
  judgeReasoningEffort: ReasoningEffort;
  /** Reasoning effort for regular scanners and the rescue pass. */
  scannerReasoningEffort: ReasoningEffort;
  /** Provider sort for both judge calls (scan + aggregation); undefined means "don't send". */
  judgeProviderSort: ProviderSort | undefined;
  /** Minimum successful scanner-pool entries required; 0 disables the check. */
  minSuccessfulScanners: number;
  language: string;
  autoSelectModels: boolean;
  maxFiles: number;
  maxChars: number;
  timeoutMs: number;
  /** Wall-clock budget per scanner call (regular, rescue, judge scan), retries included. */
  scannerTimeoutMs: number;
  /** Wall-clock budget for the aggregation judge call, retries included. */
  judgeTimeoutMs: number;
  maxTokensScanner: number;
  maxTokensJudge: number;
  commentMarker: string;
  reviewMode: ReviewMode;
  excludePaths: string[];
}

/**
 * Default glob patterns excluded from review when exclude-paths is not set.
 * Lockfiles, minified assets, snapshots, and build/vendor output add noise
 * without being human-authored code.
 */
export const DEFAULT_EXCLUDE_PATHS: string[] = [
  '**/package-lock.json',
  '**/yarn.lock',
  '**/pnpm-lock.yaml',
  '**/*.min.js',
  '**/*.min.css',
  '**/*.snap',
  '**/dist/**',
  '**/build/**',
  '**/vendor/**',
];

const COMMENT_MARKER_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Get action input with default (kebab-case input names)
 * GitHub Actions preserves hyphens in env var names (INPUT_GITHUB-TOKEN)
 * See: https://github.com/actions/runner/issues/2283
 */
export function getInput(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: string
): string {
  // GitHub Actions: github-token -> INPUT_GITHUB-TOKEN (hyphens preserved)
  const envName = `INPUT_${name.toUpperCase()}`;
  const value = env[envName];
  // Empty string counts as "not provided": workflows commonly pass
  // `input: ${{ vars.SOME_VAR }}` where the variable may be unset, which
  // arrives as '' and must not override the documented default (e.g. an
  // empty base-url would produce an invalid request URL).
  return value == null || value === '' ? defaultValue : value;
}

/**
 * Get required input (throws if missing)
 */
export function getRequiredInput(
  env: Record<string, string | undefined>,
  name: string
): string {
  const value = getInput(env, name, '');
  if (!value) {
    throw new Error(`Required input '${name}' is missing`);
  }
  return value;
}

/**
 * Parse a positive integer input value.
 * Throws a clear error naming the input when the value is not a finite
 * positive integer (e.g. "80k", "3m", "-5", "0", "1.5").
 */
export function parsePositiveInt(name: string, raw: string): number {
  const trimmed = raw.trim();
  const value = Number(trimmed);

  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(
      `Input '${name}' must be a positive integer, got '${raw}'`
    );
  }

  return value;
}

/**
 * Parse a non-negative integer input value.
 * Same as parsePositiveInt but 0 is allowed (used by inputs where 0 means
 * "disabled", e.g. min-successful-scanners).
 */
export function parseNonNegativeInt(name: string, raw: string): number {
  const trimmed = raw.trim();
  const value = Number(trimmed);

  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `Input '${name}' must be a non-negative integer, got '${raw}'`
    );
  }

  return value;
}

/**
 * Parse a list-style input (supports JSON array, multiline, or CSV).
 *
 * If the value looks like a JSON array (starts with '[') but fails to parse,
 * this throws instead of silently degrading to CSV splitting, which would
 * produce broken entries like "[gpt-4o".
 */
export function parseListInput(name: string, input: string): string[] {
  const trimmed = input.trim();

  if (trimmed.length === 0) {
    return [];
  }

  // JSON array
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(
        `Input '${name}' looks like a JSON array but failed to parse — ` +
          'quote the values (e.g. ["a/b", "c/d"]) or use CSV/multiline input'
      );
    }
    if (!Array.isArray(parsed)) {
      throw new Error(
        `Input '${name}' must be a JSON array, CSV, or multiline list`
      );
    }
    return parsed
      .map((item) => String(item).trim())
      .filter((item) => item.length > 0);
  }

  // Multiline (contains newlines)
  if (trimmed.includes('\n')) {
    return trimmed
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  // Fallback to CSV
  return trimmed
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * Parse scanner-models input (supports JSON array, multiline, or CSV)
 */
export function parseScannerModels(input: string): string[] {
  return parseListInput('scanner-models', input);
}

/** Valid scanner role values for the scanner-roles input. */
export const VALID_SCANNER_ROLES: readonly ScannerRole[] = [
  'security',
  'logic',
  'performance',
  'general',
];

function isScannerRole(value: string): value is ScannerRole {
  return (VALID_SCANNER_ROLES as readonly string[]).includes(value);
}

/**
 * Parse a single scanner-role value (case-insensitive).
 * Used by inputs that take exactly one role (e.g. judge-scan-role).
 * Throws a clear error naming the input and listing the valid values.
 */
export function parseScannerRole(name: string, raw: string): ScannerRole {
  const normalized = raw.trim().toLowerCase();
  if (!isScannerRole(normalized)) {
    throw new Error(
      `Input '${name}' has invalid value '${raw}'. ` +
        `Valid values: ${VALID_SCANNER_ROLES.join(', ')}.`
    );
  }
  return normalized;
}

/**
 * Parse the judge-scan input (case-insensitive).
 * Throws a clear error listing the valid values on anything else.
 */
export function parseJudgeScanMode(raw: string): JudgeScanMode {
  const normalized = raw.trim().toLowerCase();
  if (!(VALID_JUDGE_SCAN_MODES as readonly string[]).includes(normalized)) {
    throw new Error(
      `Input 'judge-scan' has invalid value '${raw}'. ` +
        `Valid values: ${VALID_JUDGE_SCAN_MODES.join(', ')}.`
    );
  }
  return normalized as JudgeScanMode;
}

/**
 * Parse a reasoning-effort input (case-insensitive).
 * Throws a clear error naming the input and listing the valid values.
 */
export function parseReasoningEffort(name: string, raw: string): ReasoningEffort {
  const normalized = raw.trim().toLowerCase();
  if (!(VALID_REASONING_EFFORTS as readonly string[]).includes(normalized)) {
    throw new Error(
      `Input '${name}' has invalid value '${raw}'. ` +
        `Valid values: ${VALID_REASONING_EFFORTS.join(', ')}.`
    );
  }
  return normalized as ReasoningEffort;
}

/**
 * Parse the judge-provider-sort input (case-insensitive).
 *
 * Unlike most inputs this reads the raw env value instead of getInput():
 * an explicitly empty value means "send no provider sort", so '' must not
 * collapse to the 'price' default. Unset → 'price'.
 */
export function parseJudgeProviderSort(
  env: Record<string, string | undefined>
): ProviderSort | undefined {
  const raw = env['INPUT_JUDGE-PROVIDER-SORT'];
  if (raw == null) return 'price';

  const normalized = raw.trim().toLowerCase();
  if (normalized === '') return undefined;

  if (!(VALID_PROVIDER_SORTS as readonly string[]).includes(normalized)) {
    throw new Error(
      `Input 'judge-provider-sort' has invalid value '${raw}'. ` +
        `Valid values: ${VALID_PROVIDER_SORTS.join(', ')} (or empty to disable).`
    );
  }
  return normalized as ProviderSort;
}

/**
 * Parse scanner-roles input and resolve it against the scanner model count.
 * Accepts the same three formats as scanner-models (JSON array, multiline, CSV).
 *
 * Resolution rules (result is always index-aligned with scanner-models):
 * - Empty input: modelCount <= 2 -> every scanner gets 'general';
 *   modelCount >= 3 -> round-robin security, logic, performance.
 * - Exactly one value: that role is broadcast to every scanner.
 * - Multiple values: length must equal modelCount, otherwise throws.
 */
export function parseScannerRoles(input: string, modelCount: number): ScannerRole[] {
  const entries = parseListInput('scanner-roles', input);

  const roles: ScannerRole[] = entries.map((entry) => {
    const normalized = entry.toLowerCase();
    if (!isScannerRole(normalized)) {
      throw new Error(
        `Input 'scanner-roles' contains invalid value '${entry}'. ` +
          `Valid values: ${VALID_SCANNER_ROLES.join(', ')}.`
      );
    }
    return normalized;
  });

  // Not provided: smart default. Small setups keep current behavior (general);
  // 3+ scanners round-robin the specialized roles.
  if (roles.length === 0) {
    if (modelCount <= 2) {
      return Array.from({ length: modelCount }, () => 'general' as ScannerRole);
    }
    const cycle: readonly ScannerRole[] = ['security', 'logic', 'performance'];
    return Array.from(
      { length: modelCount },
      (_, i) => cycle[i % cycle.length] as ScannerRole
    );
  }

  // Single value: broadcast to every scanner.
  if (roles.length === 1) {
    const role = roles[0] as ScannerRole;
    return Array.from({ length: modelCount }, () => role);
  }

  // Multiple values: must be index-aligned with scanner-models.
  if (roles.length !== modelCount) {
    throw new Error(
      `Input 'scanner-roles' has ${roles.length} entries but scanner-models has ` +
        `${modelCount} — provide one role per model, a single role for all ` +
        'scanners, or leave it empty for the default assignment.'
    );
  }

  return roles;
}

/**
 * Parse exclude-paths input.
 * - Empty input -> DEFAULT_EXCLUDE_PATHS
 * - The literal value "none" (case-insensitive) -> no exclusions
 * - Otherwise parsed like scanner-models (JSON array, multiline, or CSV)
 */
export function parseExcludePaths(input: string): string[] {
  const trimmed = input.trim();

  if (trimmed.length === 0) {
    return [...DEFAULT_EXCLUDE_PATHS];
  }

  if (trimmed.toLowerCase() === 'none') {
    return [];
  }

  return parseListInput('exclude-paths', trimmed);
}

/**
 * Parse action inputs from an env record (callers pass process.env)
 */
export function parseInputs(env: Record<string, string | undefined>): ActionInputs {
  const autoSelectModels =
    getInput(env, 'auto-select-models', 'false').toLowerCase() === 'true';
  const scannerModelsRaw = getInput(env, 'scanner-models', '');
  const scannerModels = parseScannerModels(scannerModelsRaw);
  const judgeModel = getInput(env, 'judge-model', '');

  // Validate auto-select-models first (not implemented in MVP)
  if (autoSelectModels) {
    throw new Error(
      'auto-select-models is not implemented in MVP. Please provide scanner-models explicitly and set auto-select-models to false.'
    );
  }

  // Validate scanner-models
  if (scannerModels.length === 0) {
    throw new Error(
      "Required input 'scanner-models' is missing. Provide a list of models (CSV, multiline, or JSON array)."
    );
  }

  // Validate judge-model
  if (!judgeModel) {
    throw new Error("Required input 'judge-model' is missing.");
  }

  // Resolve scanner roles against the parsed model list (index-aligned)
  const scannerRoles = parseScannerRoles(
    getInput(env, 'scanner-roles', ''),
    scannerModels.length
  );

  // Rescue models (optional; empty list means "reuse the fastest successful model")
  const rescueModels = parseListInput(
    'rescue-models',
    getInput(env, 'rescue-models', '')
  );

  // Judge scan configuration. judge-scan-model resolves to the judge model
  // here so downstream code never needs its own fallback logic.
  const judgeScan = parseJudgeScanMode(getInput(env, 'judge-scan', 'always'));
  const judgeScanRole = parseScannerRole(
    'judge-scan-role',
    getInput(env, 'judge-scan-role', 'general')
  );
  const judgeScanModel = getInput(env, 'judge-scan-model', judgeModel);

  // Reasoning effort per call class. The judge effort and provider sort
  // cover both judge calls — the judge scan and aggregation (index.ts).
  const judgeReasoningEffort = parseReasoningEffort(
    'judge-reasoning-effort',
    getInput(env, 'judge-reasoning-effort', 'high')
  );
  const scannerReasoningEffort = parseReasoningEffort(
    'scanner-reasoning-effort',
    getInput(env, 'scanner-reasoning-effort', 'medium')
  );
  const judgeProviderSort = parseJudgeProviderSort(env);

  // Minimum successful scanner-pool entries (0 disables the check)
  const minSuccessfulScanners = parseNonNegativeInt(
    'min-successful-scanners',
    getInput(env, 'min-successful-scanners', '1')
  );

  // Parse and validate review mode
  const reviewModeRaw = getInput(env, 'review-mode', 'summary').toLowerCase();
  if (reviewModeRaw !== 'summary' && reviewModeRaw !== 'inline') {
    throw new Error(
      `Invalid review-mode '${reviewModeRaw}'. Must be 'summary' or 'inline'.`
    );
  }
  const reviewMode: ReviewMode = reviewModeRaw;

  // Validate comment-marker: it is interpolated into an HTML comment, so it
  // must stay a safe token (no "-->", spaces, or markup).
  const commentMarker = getInput(env, 'comment-marker', 'ENTERPRISE_AI_REVIEW');
  if (!COMMENT_MARKER_PATTERN.test(commentMarker)) {
    throw new Error(
      `Input 'comment-marker' must match ${COMMENT_MARKER_PATTERN.source} ` +
        `(letters, digits, underscore, hyphen), got '${commentMarker}'`
    );
  }

  return {
    openrouterApiKey: getRequiredInput(env, 'openrouter-api-key'),
    githubToken: getRequiredInput(env, 'github-token'),
    baseUrl: getInput(env, 'base-url', 'https://openrouter.ai/api/v1'),
    scannerModels,
    scannerRoles,
    rescueModels,
    judgeModel,
    judgeScan,
    judgeScanRole,
    judgeScanModel,
    judgeReasoningEffort,
    scannerReasoningEffort,
    judgeProviderSort,
    minSuccessfulScanners,
    language: getInput(env, 'language', 'tr'),
    autoSelectModels,
    maxFiles: parsePositiveInt('max-files', getInput(env, 'max-files', '10')),
    maxChars: parsePositiveInt('max-chars', getInput(env, 'max-chars', '80000')),
    timeoutMs: parsePositiveInt('timeout-ms', getInput(env, 'timeout-ms', '600000')),
    scannerTimeoutMs: parsePositiveInt(
      'scanner-timeout-ms',
      getInput(env, 'scanner-timeout-ms', '600000')
    ),
    judgeTimeoutMs: parsePositiveInt(
      'judge-timeout-ms',
      getInput(env, 'judge-timeout-ms', '1200000')
    ),
    maxTokensScanner: parsePositiveInt(
      'max-tokens-scanner',
      getInput(env, 'max-tokens-scanner', '8000')
    ),
    maxTokensJudge: parsePositiveInt(
      'max-tokens-judge',
      getInput(env, 'max-tokens-judge', '32000')
    ),
    commentMarker,
    reviewMode,
    excludePaths: parseExcludePaths(getInput(env, 'exclude-paths', '')),
  };
}
