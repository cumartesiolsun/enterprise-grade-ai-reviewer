/**
 * OpenRouter API Client
 * MVP v0.1 - Exact spec implementation
 */

import { logger } from '../utils/logger.js';

export interface OpenRouterConfig {
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** OpenRouter unified reasoning effort levels ('none' disables reasoning). */
export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh';

/** All reasoning effort levels, ordered from least to most reasoning. */
export const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
];

/** OpenRouter provider-routing sort strategies. */
export type ProviderSort = 'price' | 'throughput' | 'latency';

/** Per-call request options layered on top of the base request body. */
export interface CallOptions {
  /** Sent as `reasoning: { effort }` on every attempt (until a provider rejects it). */
  reasoningEffort?: ReasoningEffort | undefined;
  /** Sent as `provider: { sort, allow_fallbacks: true }`; omitted when undefined. */
  providerSort?: ProviderSort | undefined;
  /**
   * Upper bound for the effort sent on empty-content retries (default 'low').
   * The retry uses the lower of this and `reasoningEffort`, so a configured
   * 'none' stays 'none' and a retry never reasons more than the first attempt.
   */
  emptyRetryEffort?: ReasoningEffort | undefined;
  /**
   * Maximum retries after a timeout (AbortError), counted separately from
   * other retry causes. Defaults to DEFAULT_MAX_TIMEOUT_RETRIES.
   */
  maxTimeoutRetries?: number | undefined;
  /**
   * Wall-clock budget for the whole call: every attempt (request AND response
   * body), every backoff sleep. Each attempt's timeout is
   * min(config.timeoutMs, remaining budget), and no attempt or backoff starts
   * once the budget is spent — the call then fails with
   * OpenRouterTimeBudgetError. Undefined means no budget (per-attempt
   * timeouts and the attempt limit still apply).
   */
  totalTimeoutMs?: number | undefined;
}

export interface OpenRouterRequest {
  model: string;
  messages: ChatMessage[];
  max_tokens: number;
  temperature: number;
  /**
   * OpenRouter unified reasoning parameter (subset used by this client).
   * Carries the configured effort from the first attempt; retries that
   * follow an empty-content response lower the effort (see
   * CallOptions.emptyRetryEffort). Dropped for good after a 400 on a body
   * carrying it. `exclude` is deliberately never sent: it does not reduce
   * reasoning (the tokens are still generated and billed), it only hides the
   * reasoning text — which is the evidence that tells a reasoning-exhausted
   * empty response apart from a legitimate empty completion.
   */
  reasoning?: {
    effort?: ReasoningEffort;
  };
  /**
   * OpenRouter provider routing. `require_parameters` is deliberately never
   * set: providers that ignore `reasoning` must stay eligible.
   */
  provider?: {
    sort: ProviderSort;
    allow_fallbacks: boolean;
  };
}

export interface OpenRouterResponse {
  id: string;
  choices: Array<{
    message: {
      role: string;
      /** May be a plain string or an array of content parts */
      content: string | Array<{ type?: string; text?: string }> | null;
      /** Hidden reasoning emitted by reasoning models — never review content */
      reasoning?: string;
    };
    finish_reason: string;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
  };
  /**
   * Set on a 200 whose body is only an error: OpenRouter sends the status
   * before the provider finishes, so a provider failure after the headers
   * arrives as 200 + `error` with no `choices`.
   */
  error?: {
    code?: number | string;
    message?: string;
  };
}

export interface OpenRouterResult {
  content: string;
  /**
   * Tokens billed across EVERY attempt of the call (empty responses and other
   * failed attempts included), not only the attempt that succeeded.
   */
  tokensUsed: number;
  finishReason: string | undefined;
  /**
   * Set only when the model legitimately returned an empty completion
   * (e.g. 'stop' with no hidden reasoning) — lets callers distinguish
   * "nothing to report" from an error. Undefined on non-empty results.
   */
  emptyReason?: string | undefined;
  /**
   * True when the content came from a retry that followed at least one empty
   * response — i.e. from a request with a lowered reasoning effort. Absent on
   * first-attempt results.
   */
  afterEmptyRetry?: boolean | undefined;
}

/** Maximum characters of an upstream error body embedded in Error messages */
const MAX_ERROR_BODY_CHARS = 300;

/**
 * Default retry limit after a timeout (AbortError). Each timeout already cost
 * a full timeoutMs (10 min by default), so the attempt budget would multiply
 * an already-long wait; other retry causes are not affected.
 */
const DEFAULT_MAX_TIMEOUT_RETRIES = 1;

/** Upper bound for any single retry delay (covers Retry-After abuse) */
const MAX_RETRY_DELAY_MS = 30000;

/**
 * Cap for adaptive max_tokens growth on empty-content retries. A budget
 * already above the cap is kept as-is — retries never shrink max_tokens.
 */
const EMPTY_RETRY_MAX_TOKENS_CAP = 16000;

/**
 * An empty-content retry is skipped when, at the throughput the empty attempt
 * showed, generating the retry's full max_tokens (plus its backoff) could not
 * finish within the remaining time budget. Such a retry can only end in the
 * budget timeout — after keeping the judge waiting for the rest of it.
 */
function estimateRetryMs(
  attemptDurationMs: number,
  completionTokens: number | undefined,
  nextMaxTokens: number,
  backoffDelayMs: number
): number | undefined {
  if (completionTokens === undefined || completionTokens <= 0 || attemptDurationMs <= 0) {
    return undefined;
  }
  return Math.round((attemptDurationMs * nextMaxTokens) / completionTokens) + backoffDelayMs;
}

/** Node/undici error codes that indicate a (retryable) network failure */
const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'ECONNRESET',
  'ETIMEDOUT',
]);

/**
 * Error thrown for non-2xx HTTP responses from OpenRouter.
 * Carries the status so the retry loop can classify it without
 * ever falling back to fragile message-substring matching.
 */
export class OpenRouterHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'OpenRouterHttpError';
    this.status = status;
    this.retryable = isRetryableStatus(status);
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Error thrown when OpenRouter returns a 2xx response whose extracted
 * content is missing/empty and it is NOT a legitimate empty completion.
 * The common real-world cause: reasoning models burn the whole max_tokens
 * budget on hidden reasoning and return an empty/absent content field.
 *
 * Always retryable — the retry loop reacts by doubling max_tokens and
 * lowering the reasoning effort.
 *
 * The message surfaces verbatim in the PR comment's Sources line, so it
 * embeds finish_reason, completion_tokens, and reasoning presence/length
 * (plus usage-reported reasoning_tokens when known) to make failures
 * diagnosable at a glance.
 */
export class OpenRouterEmptyError extends Error {
  readonly retryable = true;
  readonly finishReason: string | undefined;
  readonly completionTokens: number | undefined;
  readonly reasoningLength: number | undefined;
  readonly reasoningTokens: number | undefined;

  constructor(details: {
    finishReason: string | undefined;
    completionTokens: number | undefined;
    reasoningLength: number | undefined;
    reasoningTokens?: number | undefined;
  }) {
    const reasoningInfo =
      details.reasoningLength !== undefined
        ? `present (${details.reasoningLength} chars)`
        : 'absent';
    const reasoningTokensInfo =
      details.reasoningTokens !== undefined
        ? `, reasoning_tokens=${details.reasoningTokens}`
        : '';
    super(
      `OpenRouter returned empty response ` +
        `(finish_reason=${details.finishReason ?? 'unknown'}, ` +
        `completion_tokens=${details.completionTokens ?? 'unknown'}, ` +
        `reasoning=${reasoningInfo}${reasoningTokensInfo})`
    );
    this.name = 'OpenRouterEmptyError';
    this.finishReason = details.finishReason;
    this.completionTokens = details.completionTokens;
    this.reasoningLength = details.reasoningLength;
    this.reasoningTokens = details.reasoningTokens;
  }
}

/**
 * Error thrown when a call's total time budget (CallOptions.totalTimeoutMs)
 * runs out — either an attempt was cut short by the budget, or not enough
 * budget was left for the next backoff + attempt. The message embeds the last
 * attempt's error so the Sources line stays diagnosable.
 */
export class OpenRouterTimeBudgetError extends Error {
  readonly budgetMs: number;
  readonly attempts: number;
  readonly lastError: Error | undefined;

  constructor(
    budgetMs: number,
    attempts: number,
    lastError: Error | undefined,
    /** Why the budget is considered spent, when not simply elapsed. */
    detail?: string
  ) {
    super(
      `OpenRouter call hit its total timeout (${budgetMs}ms) after ` +
        `${attempts} attempt${attempts === 1 ? '' : 's'}` +
        (detail ? `: ${detail}` : '') +
        (lastError ? `; last error: ${lastError.message}` : '')
    );
    this.name = 'OpenRouterTimeBudgetError';
    this.budgetMs = budgetMs;
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

/**
 * Tokens billed across every attempt of a call that ultimately failed.
 * callOpenRouter attaches the count to the error it throws; returns 0 for
 * any other value.
 */
export function getTokensUsed(error: unknown): number {
  if (error !== null && typeof error === 'object' && 'tokensUsed' in error) {
    const value: unknown = (error as { tokensUsed?: unknown }).tokensUsed;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return 0;
}

function attachTokensUsed<E extends Error>(error: E, tokensUsed: number): E {
  try {
    Object.defineProperty(error, 'tokensUsed', {
      value: tokensUsed,
      configurable: true,
      enumerable: false,
      writable: true,
    });
  } catch {
    // A frozen/non-extensible error just loses the count — never mask it.
  }
  return error;
}

/**
 * Extract the review text from a message content field.
 * OpenRouter providers return either a plain string or an array of parts
 * like [{ type: 'text', text: '...' }] — join the text of text-type parts
 * and ignore everything else. Returns null when content is absent or has
 * an unrecognized shape.
 */
function extractTextContent(content: unknown): string | null {
  if (typeof content === 'string') return content;

  if (Array.isArray(content)) {
    let text = '';
    for (const part of content as unknown[]) {
      if (part === null || typeof part !== 'object') continue;
      const candidate = part as { type?: unknown; text?: unknown };
      if (candidate.type === 'text' && typeof candidate.text === 'string') {
        text += candidate.text;
      }
    }
    return text;
  }

  return null;
}

/**
 * Effort for an empty-content retry: the lower of the configured effort and
 * the retry cap. Without a configured effort, the cap itself is used.
 */
function resolveEmptyRetryEffort(
  configured: ReasoningEffort | undefined,
  cap: ReasoningEffort
): ReasoningEffort {
  if (configured === undefined) return cap;
  return REASONING_EFFORTS.indexOf(configured) < REASONING_EFFORTS.indexOf(cap)
    ? configured
    : cap;
}

/**
 * Check if HTTP status is retryable (429, 5xx)
 */
function isRetryableStatus(status: number): boolean {
  // Rate limit
  if (status === 429) return true;

  // Server errors (5xx)
  if (status >= 500 && status < 600) return true;

  return false;
}

/**
 * Timeout errors surface as AbortError (from our AbortController)
 */
function isTimeoutError(error: Error): boolean {
  return error.name === 'AbortError';
}

/**
 * Network errors: undici's fetch throws TypeError for network failures,
 * often with an `error.cause` carrying a typical syscall code.
 */
function isNetworkError(error: Error): boolean {
  if (error instanceof TypeError) return true;

  const cause: unknown = (error as { cause?: unknown }).cause;
  if (cause !== null && typeof cause === 'object' && 'code' in cause) {
    const code: unknown = (cause as { code?: unknown }).code;
    return typeof code === 'string' && NETWORK_ERROR_CODES.has(code);
  }

  return false;
}

/**
 * Truncate an upstream error body before embedding it in an Error message
 */
function truncateErrorBody(text: string): string {
  if (text.length <= MAX_ERROR_BODY_CHARS) return text;
  return `${text.slice(0, MAX_ERROR_BODY_CHARS)}…`;
}

/**
 * Parse a Retry-After header in seconds form. Returns milliseconds,
 * or undefined when the header is absent or unparseable.
 */
function parseRetryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (header === null) return undefined;

  const seconds = Number(header.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;

  return seconds * 1000;
}

/**
 * Sleep for specified milliseconds
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Interpret a 2xx OpenRouter response body.
 * - Non-empty extracted content → normal result (with 'length' warning)
 * - finish_reason 'content_filter' → non-retryable failure regardless of
 *   content: the provider blocked or censored the completion, so retrying
 *   (or trusting partial output) cannot help
 * - Empty content + finish_reason 'stop' + no hidden reasoning →
 *   legitimate empty completion: result with content '' and emptyReason
 * - Everything else empty (finish_reason 'length', reasoning present,
 *   missing choice/message, or any other/undefined finish_reason —
 *   interpreted conservatively as a failure, since we cannot prove the
 *   model had nothing to say) → OpenRouterEmptyError
 */
function interpretResponse(
  data: OpenRouterResponse,
  model: string,
  maxTokens: number
): OpenRouterResult {
  const choice = data.choices?.[0];
  const message = choice?.message;
  const content = extractTextContent(message?.content);
  const reasoning =
    typeof message?.reasoning === 'string' ? message.reasoning : undefined;
  const rawReasoningTokens = data.usage?.completion_tokens_details?.reasoning_tokens;
  const reasoningTokens =
    typeof rawReasoningTokens === 'number' && Number.isFinite(rawReasoningTokens)
      ? rawReasoningTokens
      : undefined;
  const hasReasoningText = reasoning !== undefined && reasoning.length > 0;
  // Usage-reported reasoning tokens count as hidden reasoning even when the
  // text is absent (a provider may omit it): an empty completion after real
  // reasoning is never a legitimate "nothing to report".
  const hasReasoning = hasReasoningText || (reasoningTokens ?? 0) > 0;
  const finishReason: string | undefined = choice?.finish_reason;
  const tokensUsed = data.usage?.total_tokens ?? 0;

  // Fail fast on provider content filtering: a plain (non-retryable) error —
  // adaptive retry cannot un-censor a completion, and partial filtered output
  // is not trustworthy review content.
  if (finishReason === 'content_filter') {
    throw new Error(
      `OpenRouter response blocked by provider content filter ` +
        `(finish_reason=content_filter, completion_tokens=${data.usage?.completion_tokens ?? 'unknown'})`
    );
  }

  if (message === undefined || content === null || content === '') {
    if (message !== undefined && finishReason === 'stop' && !hasReasoning) {
      // Legitimate "nothing to report" completion — upstream classifies
      // this as SKIPPED via the empty content.
      logger.debug('OpenRouter returned a legitimate empty completion', {
        model,
        finishReason,
      });
      return { content: '', tokensUsed, finishReason, emptyReason: finishReason };
    }

    throw new OpenRouterEmptyError({
      finishReason,
      completionTokens: data.usage?.completion_tokens,
      reasoningLength: hasReasoningText ? reasoning.length : undefined,
      reasoningTokens,
    });
  }

  if (finishReason === 'length') {
    logger.warn(
      'OpenRouter response was truncated by max_tokens (finish_reason=length)',
      { model, maxTokens }
    );
  }

  logger.debug(`OpenRouter response received`, {
    model,
    tokensUsed,
    contentLength: content.length,
    finishReason,
    reasoningPresent: hasReasoning,
    reasoningLength: reasoning?.length ?? 0,
  });

  return { content, tokensUsed, finishReason };
}

/**
 * Error for a 200 response whose body carries only an `error` object (a
 * provider failure after OpenRouter already sent the headers). Classified
 * exactly like a non-2xx response with the embedded code.
 */
function errorFromBody(data: OpenRouterResponse): OpenRouterHttpError | undefined {
  if (data.error === undefined || data.error === null) return undefined;
  if (Array.isArray(data.choices) && data.choices.length > 0) return undefined;

  const numericCode = Number(data.error.code);
  const status =
    Number.isInteger(numericCode) && numericCode >= 400 && numericCode < 600
      ? numericCode
      : 502;
  const detail = truncateErrorBody(
    typeof data.error.message === 'string' ? data.error.message : 'error in response body'
  );
  return new OpenRouterHttpError(status, `OpenRouter API error ${status}: ${detail}`);
}

/**
 * Call OpenRouter API with retry policy
 * - Retry only for 429, 5xx, network/timeout errors, and empty-content
 *   responses (OpenRouterEmptyError)
 * - 4 total attempts (1 initial + 3 retries), exponential backoff between
 *   them: 1s, 2s, 4s
 * - Each attempt's timeout covers the whole exchange — request, headers AND
 *   response body. (OpenRouter sends keep-alive whitespace on non-streaming
 *   calls, so headers arrive at once and the generation happens while the
 *   body is read; a timer cleared after fetch() would never fire.)
 * - `options.totalTimeoutMs` bounds the whole call: attempt timeouts shrink
 *   to the remaining budget and no attempt/backoff starts once it is spent
 *   (OpenRouterTimeBudgetError). An empty-content retry is also skipped when,
 *   at the throughput the empty attempt showed, its full max_tokens could not
 *   be generated in the time left (v0.7.1)
 * - On 429, a Retry-After header (seconds form) is honored:
 *   max(retryAfter, backoff), capped at 30s
 * - Do not retry 400 (or any other non-429/non-5xx status), EXCEPT a 400
 *   for a request body that carried the `reasoning` parameter — that is
 *   treated as "provider rejects the reasoning field": it is dropped for
 *   all subsequent attempts (keeping the raised max_tokens) and retried
 * - A 200 whose body is only an `error` object is classified like a non-2xx
 *   response with the embedded code
 * - `options.reasoningEffort` is sent as `reasoning: { effort }` from the
 *   first attempt; without it, first attempts carry no reasoning field
 * - After an empty-content response, the retry doubles max_tokens
 *   (compounding, capped at 16000 — a larger configured budget is kept,
 *   never lowered) and sends `reasoning: { effort }` with
 *   effort = min(configured effort, options.emptyRetryEffort ?? 'low')
 * - `options.providerSort` is sent as `provider: { sort, allow_fallbacks: true }`
 *   on every attempt
 * - Timeouts are retried at most `options.maxTimeoutRetries` times (default 1);
 *   network, HTTP and empty-content retries keep the overall attempt budget
 * - `tokensUsed` (on the result, or via getTokensUsed() on the thrown error)
 *   sums the usage of every attempt that returned a body
 * - `afterEmptyRetry` marks content produced by a retry after an empty
 *   response (reduced effort) — weaker evidence than a first-attempt answer
 */
export async function callOpenRouter(
  config: OpenRouterConfig,
  model: string,
  messages: ChatMessage[],
  maxTokens: number,
  temperature: number = 0.3,
  options: CallOptions = {}
): Promise<OpenRouterResult> {
  const url = `${config.baseUrl}/chat/completions`;
  const maxAttempts = 4; // 1 initial + 3 retries
  const backoffDelays = [1000, 2000, 4000]; // 1s, 2s, 4s
  const { reasoningEffort, providerSort, totalTimeoutMs } = options;
  const emptyRetryEffort = resolveEmptyRetryEffort(
    reasoningEffort,
    options.emptyRetryEffort ?? 'low'
  );

  const callStart = Date.now();
  const deadline = totalTimeoutMs !== undefined ? callStart + totalTimeoutMs : undefined;
  const remainingMs = (): number =>
    deadline === undefined ? Number.POSITIVE_INFINITY : deadline - Date.now();

  let currentMaxTokens = maxTokens;
  let emptyRetry = false; // set after an empty-content response
  let reasoningRejected = false; // set after a 400 on a reasoning-carrying body
  const maxTimeoutRetries = options.maxTimeoutRetries ?? DEFAULT_MAX_TIMEOUT_RETRIES;
  let timeoutRetries = 0;
  let tokensUsed = 0; // summed over every attempt that returned a body
  let attemptsMade = 0;

  let lastError: Error | null = null;

  /** The final error of the call, carrying the tokens billed so far. */
  const fail = (error: Error): Error => attachTokensUsed(error, tokensUsed);
  const budgetExhausted = (): Error =>
    fail(
      new OpenRouterTimeBudgetError(totalTimeoutMs ?? 0, attemptsMade, lastError ?? undefined)
    );
  /** Sleep before a retry — or fail now if the budget cannot fit it. */
  const waitBeforeRetry = async (delayMs: number): Promise<void> => {
    if (remainingMs() <= delayMs) {
      throw budgetExhausted();
    }
    await sleep(delayMs);
  };

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const remainingBeforeAttempt = remainingMs();
    if (remainingBeforeAttempt <= 0) {
      throw budgetExhausted();
    }
    const attemptTimeoutMs = Math.min(config.timeoutMs, remainingBeforeAttempt);

    const requestBody: OpenRouterRequest = {
      model,
      messages,
      max_tokens: currentMaxTokens,
      temperature,
    };
    if (!reasoningRejected) {
      const effort = emptyRetry ? emptyRetryEffort : reasoningEffort;
      if (effort !== undefined) {
        requestBody.reasoning = { effort };
      }
    }
    const includeReasoning = requestBody.reasoning !== undefined;
    if (providerSort !== undefined) {
      requestBody.provider = { sort: providerSort, allow_fallbacks: true };
    }

    const attemptStart = Date.now();
    attemptsMade++;

    try {
      logger.debug(`OpenRouter request attempt ${attempt + 1}/${maxAttempts}`, {
        model,
        maxTokens: currentMaxTokens,
        reasoningEffort: requestBody.reasoning?.effort,
        providerSort,
        attemptTimeoutMs,
      });

      // One timer covers the request, the headers AND the body read: the
      // abort signal must stay armed until the JSON is fully parsed.
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), attemptTimeoutMs);
      let data: OpenRouterResponse;
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${config.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        });

        if (!response.ok) {
          const errorText = truncateErrorBody(await response.text());
          const retryAfterMs =
            response.status === 429 ? parseRetryAfterMs(response) : undefined;

          throw new OpenRouterHttpError(
            response.status,
            `OpenRouter API error ${response.status}: ${errorText}`,
            retryAfterMs
          );
        }

        data = (await response.json()) as OpenRouterResponse;
      } finally {
        // Always clear the abort timer — even when fetch or the body read
        // rejects — otherwise the pending timer keeps the process alive.
        clearTimeout(timeoutId);
      }

      tokensUsed += data.usage?.total_tokens ?? 0;

      const bodyError = errorFromBody(data);
      if (bodyError !== undefined) {
        throw bodyError;
      }

      const result = interpretResponse(data, model, currentMaxTokens);
      return { ...result, tokensUsed, ...(emptyRetry ? { afterEmptyRetry: true } : {}) };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      const isLastAttempt = attempt >= maxAttempts - 1;
      const backoffDelay = backoffDelays[attempt] ?? 4000;
      const retryLog = {
        model,
        attempt: attempt + 1,
        maxAttempts,
        attemptDurationMs: Date.now() - attemptStart,
        elapsedMs: Date.now() - callStart,
        ...(deadline !== undefined ? { remainingBudgetMs: Math.max(0, remainingMs()) } : {}),
      };

      // A timeout caused by the shrunken, budget-limited attempt timer is the
      // budget running out — not an ordinary (retryable) timeout.
      if (isTimeoutError(lastError) && attemptTimeoutMs < config.timeoutMs) {
        throw budgetExhausted();
      }

      // Our own HTTP-status errors are classified by status only — they
      // must never be re-classified as network/timeout errors based on
      // whatever the upstream body happened to contain.
      if (lastError instanceof OpenRouterHttpError) {
        // A 400 for a body that carried the unified `reasoning` parameter
        // usually means this provider rejects that field. Instead of
        // hard-failing (400 is normally non-retryable), drop the field
        // for all subsequent attempts, keep the raised max_tokens, and
        // retry within the remaining attempt budget. A 400 on a body
        // without `reasoning` stays non-retryable as before.
        if (lastError.status === 400 && includeReasoning && !isLastAttempt) {
          reasoningRejected = true;
          logger.warn(
            'OpenRouter rejected the reasoning parameter (400), retrying without it',
            { ...retryLog, delay: backoffDelay, maxTokens: currentMaxTokens }
          );
          await waitBeforeRetry(backoffDelay);
          continue;
        }

        if (!lastError.retryable || isLastAttempt) {
          throw fail(lastError);
        }

        let delayMs = backoffDelay;
        if (lastError.retryAfterMs !== undefined) {
          delayMs = Math.min(
            Math.max(lastError.retryAfterMs, backoffDelay),
            MAX_RETRY_DELAY_MS
          );
        }

        logger.warn(`OpenRouter retryable error ${lastError.status}, retrying...`, {
          ...retryLog,
          delay: delayMs,
        });
        await waitBeforeRetry(delayMs);
        continue;
      }

      // Empty-content responses are retryable: double the token budget
      // (the usual cause is a reasoning model burning all of max_tokens
      // on hidden reasoning) and lower the reasoning effort on the next
      // attempt. The doubling compounds across consecutive empty retries,
      // capped at EMPTY_RETRY_MAX_TOKENS_CAP — but a budget that already
      // exceeds the cap is kept rather than cut. Repeating a request is not
      // futile: sampling and provider routing differ between attempts.
      if (lastError instanceof OpenRouterEmptyError) {
        if (isLastAttempt) {
          throw fail(lastError);
        }

        const nextMaxTokens = Math.max(
          currentMaxTokens,
          Math.min(currentMaxTokens * 2, EMPTY_RETRY_MAX_TOKENS_CAP)
        );

        // A retry that cannot finish inside the budget is not attempted: at
        // the throughput this attempt showed, its full token budget would
        // outlast the time left (e.g. 221s for 8000 tokens → ~442s for 16000
        // with 378s remaining).
        if (deadline !== undefined) {
          const estimatedMs = estimateRetryMs(
            retryLog.attemptDurationMs,
            lastError.completionTokens,
            nextMaxTokens,
            backoffDelay
          );
          const remaining = Math.max(0, remainingMs());
          if (estimatedMs !== undefined && estimatedMs > remaining) {
            const tokensPerSecond =
              Math.round(
                ((lastError.completionTokens ?? 0) / retryLog.attemptDurationMs) * 1000 * 10
              ) / 10;
            logger.warn('Skipping empty-content retry: it cannot finish within the time budget', {
              ...retryLog,
              error: lastError.message,
              nextMaxTokens,
              estimatedRetryMs: estimatedMs,
              tokensPerSecond,
            });
            throw fail(
              new OpenRouterTimeBudgetError(
                totalTimeoutMs ?? 0,
                attemptsMade,
                lastError,
                `a retry at ${nextMaxTokens} max_tokens would need ~${Math.round(estimatedMs / 1000)}s ` +
                  `at the observed ~${tokensPerSecond} tokens/s, but only ` +
                  `${Math.round(remaining / 1000)}s remain`
              )
            );
          }
        }

        currentMaxTokens = nextMaxTokens;
        emptyRetry = true;

        logger.warn('OpenRouter returned empty content, retrying with adjusted request', {
          ...retryLog,
          error: lastError.message,
          delay: backoffDelay,
          nextMaxTokens: currentMaxTokens,
          nextReasoningEffort: reasoningRejected ? '(dropped)' : emptyRetryEffort,
        });
        await waitBeforeRetry(backoffDelay);
        continue;
      }

      // Timeouts have their own, tighter retry limit: each one already cost
      // a full timeoutMs.
      if (isTimeoutError(lastError) && timeoutRetries >= maxTimeoutRetries) {
        throw fail(lastError);
      }

      // Retry for timeout (AbortError) or network errors
      if ((isTimeoutError(lastError) || isNetworkError(lastError)) && !isLastAttempt) {
        if (isTimeoutError(lastError)) timeoutRetries++;
        logger.warn(`OpenRouter network/timeout error, retrying...`, {
          ...retryLog,
          error: lastError.message,
          delay: backoffDelay,
        });
        await waitBeforeRetry(backoffDelay);
        continue;
      }

      // Not retryable or max attempts reached
      throw fail(lastError);
    }
  }

  throw fail(lastError ?? new Error('OpenRouter request failed after retries'));
}
