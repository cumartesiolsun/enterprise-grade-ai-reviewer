import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  callOpenRouter,
  getTokensUsed,
  OpenRouterEmptyError,
  OpenRouterTimeBudgetError,
} from './client.js';
import type { OpenRouterConfig, ChatMessage } from './client.js';
import { logger } from '../utils/logger.js';

vi.mock('../utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

function mockResponse(
  body: object,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

const defaultConfig: OpenRouterConfig = {
  apiKey: 'test-api-key',
  baseUrl: 'https://openrouter.test',
  timeoutMs: 60000,
};

const defaultMessages: ChatMessage[] = [
  { role: 'system', content: 'You are a reviewer.' },
  { role: 'user', content: 'Review this code.' },
];

const successBody = {
  id: 'gen-123',
  choices: [
    {
      message: { role: 'assistant', content: 'Looks good!' },
      finish_reason: 'stop',
    },
  ],
  usage: {
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
  },
};

describe('callOpenRouter', () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockFetch = vi.fn();
    globalThis.fetch = mockFetch as typeof fetch;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('returns content, tokensUsed, and finishReason on successful response', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse(successBody));

    const result = await callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000, 0.5);

    expect(result).toEqual({ content: 'Looks good!', tokensUsed: 15, finishReason: 'stop' });
  });

  it('returns tokensUsed as 0 when usage is not provided', async () => {
    const bodyWithoutUsage = {
      id: 'gen-456',
      choices: [
        {
          message: { role: 'assistant', content: 'No usage info.' },
          finish_reason: 'stop',
        },
      ],
    };
    mockFetch.mockResolvedValueOnce(mockResponse(bodyWithoutUsage));

    const result = await callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);

    expect(result.content).toBe('No usage info.');
    expect(result.tokensUsed).toBe(0);
  });

  it('throws immediately on 400 error without retrying', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({ error: 'Bad request' }, 400));

    await expect(
      callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000)
    ).rejects.toThrow('OpenRouter API error 400');

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does not retry a 400 error whose body contains the word "timeout"', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('Request timeout while validating prompt', { status: 400 })
    );

    await expect(
      callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000)
    ).rejects.toThrow('OpenRouter API error 400: Request timeout while validating prompt');

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('retries on 429 and succeeds on next attempt', async () => {
    mockFetch
      .mockResolvedValueOnce(mockResponse({ error: 'Rate limited' }, 429))
      .mockResolvedValueOnce(mockResponse(successBody));

    const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toEqual({ content: 'Looks good!', tokensUsed: 15, finishReason: 'stop' });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('retries on 500 and succeeds on next attempt', async () => {
    mockFetch
      .mockResolvedValueOnce(mockResponse({ error: 'Internal server error' }, 500))
      .mockResolvedValueOnce(mockResponse(successBody));

    const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toEqual({ content: 'Looks good!', tokensUsed: 15, finishReason: 'stop' });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('makes 4 attempts with 1s, 2s, 4s backoff before failing on persistent 5xx', async () => {
    mockFetch.mockImplementation(async () => mockResponse({ error: 'Server error' }, 503));

    const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);
    const assertion = expect(promise).rejects.toThrow('OpenRouter API error 503');

    // Initial attempt fires without any timer
    await vi.advanceTimersByTimeAsync(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // First backoff: 1000ms
    await vi.advanceTimersByTimeAsync(999);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Second backoff: 2000ms
    await vi.advanceTimersByTimeAsync(1999);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    // Third backoff: 4000ms
    await vi.advanceTimersByTimeAsync(3999);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockFetch).toHaveBeenCalledTimes(4);

    // No 5th attempt — the 4th failure is final
    await assertion;
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('honors Retry-After (seconds) on 429 when larger than the backoff', async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockResponse({ error: 'Rate limited' }, 429, { 'Retry-After': '10' })
      )
      .mockResolvedValueOnce(mockResponse(successBody));

    const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);

    await vi.advanceTimersByTimeAsync(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Backoff would be 1s, but Retry-After: 10 wins
    await vi.advanceTimersByTimeAsync(9999);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const result = await promise;
    expect(result.content).toBe('Looks good!');
  });

  it('caps a huge Retry-After at 30 seconds', async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockResponse({ error: 'Rate limited' }, 429, { 'Retry-After': '3600' })
      )
      .mockResolvedValueOnce(mockResponse(successBody));

    const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);

    await vi.advanceTimersByTimeAsync(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(29999);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const result = await promise;
    expect(result.content).toBe('Looks good!');
  });

  it('falls back to normal backoff when Retry-After is unparseable', async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockResponse({ error: 'Rate limited' }, 429, { 'Retry-After': 'whenever' })
      )
      .mockResolvedValueOnce(mockResponse(successBody));

    const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);

    await vi.advanceTimersByTimeAsync(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const result = await promise;
    expect(result.content).toBe('Looks good!');
  });

  it('retries when fetch rejects with an AbortError (timeout)', async () => {
    const abortError = new Error('This operation was aborted');
    abortError.name = 'AbortError';
    mockFetch
      .mockRejectedValueOnce(abortError)
      .mockResolvedValueOnce(mockResponse(successBody));

    const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result.content).toBe('Looks good!');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  describe('maxTimeoutRetries', () => {
    function abortError(): Error {
      const error = new Error('This operation was aborted');
      error.name = 'AbortError';
      return error;
    }

    const emptyLengthBody = {
      id: 'gen-empty-length',
      choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 10, completion_tokens: 2000, total_tokens: 2010 },
    };

    it('retries a timeout once and then fails when maxTimeoutRetries is 1', async () => {
      mockFetch.mockRejectedValue(abortError());

      const promise = callOpenRouter(defaultConfig, 'judge-model', defaultMessages, 1000, 0.2, {
        maxTimeoutRetries: 1,
      });
      const captured = promise.catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      const error = await captured;

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).name).toBe('AbortError');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('succeeds when the single allowed timeout retry succeeds', async () => {
      mockFetch
        .mockRejectedValueOnce(abortError())
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'judge-model', defaultMessages, 1000, 0.2, {
        maxTimeoutRetries: 1,
      });
      await vi.runAllTimersAsync();

      expect((await promise).content).toBe('Looks good!');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('retries a timeout only once by default (scanner calls pass no limit)', async () => {
      mockFetch.mockRejectedValue(abortError());

      // Scanner-style call: no maxTimeoutRetries in the options
      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000, 0.3, {
        reasoningEffort: 'medium',
      });
      const captured = promise.catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      const error = await captured;

      expect((error as Error).name).toBe('AbortError');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('lets an explicit maxTimeoutRetries raise the default limit', async () => {
      mockFetch.mockRejectedValue(abortError());

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000, 0.3, {
        maxTimeoutRetries: 3,
      });
      const captured = promise.catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      await captured;

      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('keeps 429/5xx retries on the full budget after the one timeout retry is spent', async () => {
      mockFetch
        .mockRejectedValueOnce(abortError()) // timeout → the one allowed retry
        .mockResolvedValueOnce(mockResponse({ error: 'rate limited' }, 429))
        .mockResolvedValueOnce(mockResponse({ error: 'upstream down' }, 503))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);
      await vi.runAllTimersAsync();

      expect((await promise).content).toBe('Looks good!');
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('fails on a second timeout even after 5xx retries in between', async () => {
      mockFetch
        .mockRejectedValueOnce(abortError()) // timeout → the one allowed retry
        .mockResolvedValueOnce(mockResponse({ error: 'upstream down' }, 500))
        .mockRejectedValueOnce(abortError()); // second timeout → no retry left

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);
      const captured = promise.catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      const error = await captured;

      expect((error as Error).name).toBe('AbortError');
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('does not spend the timeout limit on empty-content retries', async () => {
      mockFetch
        .mockResolvedValueOnce(mockResponse(emptyLengthBody)) // empty → adaptive retry
        .mockResolvedValueOnce(mockResponse(emptyLengthBody)) // empty → adaptive retry
        .mockRejectedValueOnce(abortError()) // first timeout → the one allowed retry
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000, 0.3, {
        reasoningEffort: 'medium',
      });
      await vi.runAllTimersAsync();

      expect((await promise).content).toBe('Looks good!');
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('does not limit network-error retries', async () => {
      mockFetch
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'judge-model', defaultMessages, 1000, 0.2, {
        maxTimeoutRetries: 1,
      });
      await vi.runAllTimersAsync();

      expect((await promise).content).toBe('Looks good!');
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('allows no timeout retry at all when maxTimeoutRetries is 0', async () => {
      mockFetch.mockRejectedValue(abortError());

      const promise = callOpenRouter(defaultConfig, 'judge-model', defaultMessages, 1000, 0.2, {
        maxTimeoutRetries: 0,
      });
      const captured = promise.catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      await captured;

      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  it('retries when fetch rejects with a network TypeError', async () => {
    mockFetch
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(mockResponse(successBody));

    const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result.content).toBe('Looks good!');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('retries when the error cause carries a network error code', async () => {
    const networkError = new Error('request failed');
    (networkError as { cause?: unknown }).cause = { code: 'ECONNRESET' };
    mockFetch
      .mockRejectedValueOnce(networkError)
      .mockResolvedValueOnce(mockResponse(successBody));

    const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result.content).toBe('Looks good!');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('does not retry an unrecognized fetch rejection', async () => {
    mockFetch.mockRejectedValueOnce(new Error('boom'));

    await expect(
      callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000)
    ).rejects.toThrow('boom');

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('clears the abort timer even when fetch rejects (no timer leak)', async () => {
    mockFetch.mockRejectedValueOnce(new Error('boom'));

    await expect(
      callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000)
    ).rejects.toThrow('boom');

    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the abort timer after a successful call', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse(successBody));

    await callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);

    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns emptyReason when content is an empty string with finish_reason stop', async () => {
    const emptyContentBody = {
      id: 'gen-empty',
      choices: [
        {
          message: { role: 'assistant', content: '' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
    };
    mockFetch.mockResolvedValueOnce(mockResponse(emptyContentBody));

    const result = await callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);

    expect(result).toEqual({
      content: '',
      tokensUsed: 10,
      finishReason: 'stop',
      emptyReason: 'stop',
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('retries on empty response with no choices instead of failing immediately', async () => {
    const emptyBody = {
      id: 'gen-789',
      choices: [],
    };
    mockFetch
      .mockResolvedValueOnce(mockResponse(emptyBody))
      .mockResolvedValueOnce(mockResponse(successBody));

    const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result.content).toBe('Looks good!');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('treats a missing content field with finish_reason stop as a legitimate empty completion', async () => {
    const missingContentBody = {
      id: 'gen-missing',
      choices: [
        {
          message: { role: 'assistant' },
          finish_reason: 'stop',
        },
      ],
    };
    mockFetch.mockResolvedValueOnce(mockResponse(missingContentBody));

    const result = await callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);

    expect(result).toEqual({
      content: '',
      tokensUsed: 0,
      finishReason: 'stop',
      emptyReason: 'stop',
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('truncates upstream error bodies to 300 chars in error messages', async () => {
    mockFetch.mockResolvedValueOnce(new Response('x'.repeat(500), { status: 400 }));

    await expect(
      callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000)
    ).rejects.toThrow(`OpenRouter API error 400: ${'x'.repeat(300)}…`);
  });

  it('logs a warning when finish_reason is "length"', async () => {
    const lengthBody = {
      id: 'gen-length',
      choices: [
        {
          message: { role: 'assistant', content: '{"findings": [' },
          finish_reason: 'length',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 1000, total_tokens: 1010 },
    };
    mockFetch.mockResolvedValueOnce(mockResponse(lengthBody));

    const result = await callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);

    expect(result.finishReason).toBe('length');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('max_tokens'),
      expect.objectContaining({ model: 'test-model' })
    );
  });

  it('sends correct headers including Authorization Bearer and Content-Type', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse(successBody));

    await callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);

    const fetchCall = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = fetchCall[1].headers as Record<string, string>;

    expect(headers['Authorization']).toBe('Bearer test-api-key');
    expect(headers['Content-Type']).toBe('application/json');
  });

  it('sends correct request body with model, messages, max_tokens, and temperature', async () => {
    mockFetch.mockResolvedValueOnce(mockResponse(successBody));

    await callOpenRouter(defaultConfig, 'my-model', defaultMessages, 2000, 0.7);

    const fetchCall = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(fetchCall[1].body as string) as Record<string, unknown>;

    expect(fetchCall[0]).toBe('https://openrouter.test/chat/completions');
    expect(body.model).toBe('my-model');
    expect(body.messages).toEqual(defaultMessages);
    expect(body.max_tokens).toBe(2000);
    expect(body.temperature).toBe(0.7);
  });

  describe('content extraction', () => {
    it('joins the text fields of text-type parts when content is an array', async () => {
      const partsBody = {
        id: 'gen-parts',
        choices: [
          {
            message: {
              role: 'assistant',
              content: [
                { type: 'text', text: 'Part one. ' },
                { type: 'image_url', image_url: { url: 'https://example.test/x.png' } },
                { type: 'text', text: 'Part two.' },
                { type: 'audio', data: 'zzz' },
              ],
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
      };
      mockFetch.mockResolvedValueOnce(mockResponse(partsBody));

      const result = await callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);

      expect(result.content).toBe('Part one. Part two.');
      expect(result.finishReason).toBe('stop');
    });

    it('returns content and never leaks the reasoning field into it', async () => {
      const reasoningBody = {
        id: 'gen-reasoning',
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'The final answer.',
              reasoning: 'SECRET chain of thought that must not leak',
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 500, total_tokens: 510 },
      };
      mockFetch.mockResolvedValueOnce(mockResponse(reasoningBody));

      const result = await callOpenRouter(defaultConfig, 'test-model', defaultMessages, 1000);

      expect(result.content).toBe('The final answer.');
      expect(result.content).not.toContain('SECRET');
      expect(result.emptyReason).toBeUndefined();
    });
  });

  describe('empty-content adaptive retry', () => {
    const emptyLengthBody = {
      id: 'gen-empty-length',
      choices: [
        {
          message: { role: 'assistant', content: '' },
          finish_reason: 'length',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 2000, total_tokens: 2010 },
    };

    function requestBodyOfCall(index: number): Record<string, unknown> {
      const fetchCall = mockFetch.mock.calls[index] as [string, RequestInit];
      return JSON.parse(fetchCall[1].body as string) as Record<string, unknown>;
    }

    it('retries empty + finish_reason length with doubled max_tokens and a lowered effort (never reasoning exclusion)', async () => {
      mockFetch
        .mockResolvedValueOnce(mockResponse(emptyLengthBody))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 2000);
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.content).toBe('Looks good!');
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // First attempt body is byte-identical to the pre-v0.5 request:
      // original max_tokens and no reasoning field at all.
      const firstRawBody = (mockFetch.mock.calls[0] as [string, RequestInit])[1].body;
      expect(firstRawBody).toBe(
        JSON.stringify({
          model: 'test-model',
          messages: defaultMessages,
          max_tokens: 2000,
          temperature: 0.3,
        })
      );

      const retryBody = requestBodyOfCall(1);
      expect(retryBody.max_tokens).toBe(4000);
      expect(retryBody.reasoning).toEqual({ effort: 'low' });
    });

    it('throws OpenRouterEmptyError with diagnostics after 4 empty length attempts', async () => {
      mockFetch.mockImplementation(async () => mockResponse(emptyLengthBody));

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 2000);
      const captured = promise.catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      const error = await captured;

      expect(mockFetch).toHaveBeenCalledTimes(4);
      expect(error).toBeInstanceOf(OpenRouterEmptyError);
      const message = (error as OpenRouterEmptyError).message;
      expect(message).toContain('finish_reason=length');
      expect(message).toContain('completion_tokens=2000');
      expect(message).toContain('reasoning=absent');
    });

    it('retries when content is empty but hidden reasoning is present', async () => {
      const emptyWithReasoningBody = {
        id: 'gen-empty-reasoning',
        choices: [
          {
            message: {
              role: 'assistant',
              content: '',
              reasoning: 'thought about it for a very long time',
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 900, total_tokens: 910 },
      };
      mockFetch
        .mockResolvedValueOnce(mockResponse(emptyWithReasoningBody))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 2000);
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.content).toBe('Looks good!');
      expect(result.emptyReason).toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(2);

      const retryBody = requestBodyOfCall(1);
      expect(retryBody.max_tokens).toBe(4000);
      expect(retryBody.reasoning).toEqual({ effort: 'low' });
    });

    it('includes reasoning presence and length in the error diagnostics', async () => {
      const emptyWithReasoningBody = {
        id: 'gen-empty-reasoning-diag',
        choices: [
          {
            message: {
              role: 'assistant',
              content: '',
              reasoning: 'x'.repeat(42),
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 900, total_tokens: 910 },
      };
      mockFetch.mockImplementation(async () => mockResponse(emptyWithReasoningBody));

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 2000);
      const captured = promise.catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      const error = await captured;

      expect(error).toBeInstanceOf(OpenRouterEmptyError);
      const message = (error as OpenRouterEmptyError).message;
      expect(message).toContain('finish_reason=stop');
      expect(message).toContain('completion_tokens=900');
      expect(message).toContain('reasoning=present (42 chars)');
    });

    it('retries empty content with an unrecognized finish_reason (conservative)', async () => {
      const unknownReasonBody = {
        id: 'gen-unknown',
        choices: [
          {
            message: { role: 'assistant', content: '' },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
      };
      mockFetch
        .mockResolvedValueOnce(mockResponse(unknownReasonBody))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 2000);
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.content).toBe('Looks good!');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('fails fast on finish_reason content_filter — no adaptive retry (v0.5.1)', async () => {
      const contentFilterBody = {
        id: 'gen-filtered',
        choices: [
          {
            message: { role: 'assistant', content: '' },
            finish_reason: 'content_filter',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
      };
      mockFetch.mockResolvedValue(mockResponse(contentFilterBody));

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 2000);
      const captured = promise.catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      const error = await captured;

      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain('content filter');
      expect(message).toContain('finish_reason=content_filter');
      expect(message).toContain('completion_tokens=0');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('fails fast on content_filter even when partial content is present', async () => {
      const partialFilteredBody = {
        id: 'gen-partial-filtered',
        choices: [
          {
            message: { role: 'assistant', content: 'Partial revi' },
            finish_reason: 'content_filter',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      };
      mockFetch.mockResolvedValue(mockResponse(partialFilteredBody));

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 2000);
      const captured = promise.catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      const error = await captured;

      expect((error as Error).message).toContain('finish_reason=content_filter');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('retries a missing message instead of dying on attempt 1', async () => {
      const noMessageBody = {
        id: 'gen-no-message',
        choices: [{ finish_reason: 'stop' }],
      };
      mockFetch
        .mockResolvedValueOnce(mockResponse(noMessageBody))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 2000);
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.content).toBe('Looks good!');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('drops the reasoning field but keeps doubled max_tokens after a 400 on a reasoning body', async () => {
      mockFetch
        .mockResolvedValueOnce(mockResponse(emptyLengthBody)) // attempt 1: empty → adaptive retry
        .mockResolvedValueOnce(mockResponse({ error: 'reasoning is not supported' }, 400)) // attempt 2 carried reasoning
        .mockResolvedValueOnce(mockResponse(successBody)); // attempt 3: no reasoning, tokens kept

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 2000);
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.content).toBe('Looks good!');
      expect(mockFetch).toHaveBeenCalledTimes(3);

      const secondBody = requestBodyOfCall(1);
      expect(secondBody.reasoning).toEqual({ effort: 'low' });
      expect(secondBody.max_tokens).toBe(4000);

      const thirdBody = requestBodyOfCall(2);
      expect(thirdBody).not.toHaveProperty('reasoning');
      expect(thirdBody.max_tokens).toBe(4000);
    });

    it('caps compounding max_tokens doubling at 16000', async () => {
      mockFetch.mockImplementation(async () => mockResponse(emptyLengthBody));

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 6000);
      const captured = promise.catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      const error = await captured;

      expect(error).toBeInstanceOf(OpenRouterEmptyError);
      expect(mockFetch).toHaveBeenCalledTimes(4);

      // 6000 → 12000 → 16000 (cap of 24000) → 16000
      expect(requestBodyOfCall(0).max_tokens).toBe(6000);
      expect(requestBodyOfCall(1).max_tokens).toBe(12000);
      expect(requestBodyOfCall(2).max_tokens).toBe(16000);
      expect(requestBodyOfCall(3).max_tokens).toBe(16000);

      // First attempt never carries the reasoning field; retries do.
      expect(requestBodyOfCall(0)).not.toHaveProperty('reasoning');
      expect(requestBodyOfCall(1)).toHaveProperty('reasoning');
    });
  });

  describe('reasoning effort and provider routing options', () => {
    function requestBodyOfCall(index: number): Record<string, unknown> {
      const fetchCall = mockFetch.mock.calls[index] as [string, RequestInit];
      return JSON.parse(fetchCall[1].body as string) as Record<string, unknown>;
    }

    const emptyLengthBody = {
      id: 'gen-empty-length',
      choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 10, completion_tokens: 2000, total_tokens: 2010 },
    };

    it('omits reasoning and provider entirely when no options are given', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(successBody));

      await callOpenRouter(defaultConfig, 'test-model', defaultMessages, 2000);

      const body = requestBodyOfCall(0);
      expect(body).not.toHaveProperty('reasoning');
      expect(body).not.toHaveProperty('provider');
    });

    it.each([['none'], ['low'], ['medium'], ['high'], ['xhigh']] as const)(
      'sends reasoning.effort=%s on the first attempt',
      async (effort) => {
        mockFetch.mockResolvedValueOnce(mockResponse(successBody));

        await callOpenRouter(defaultConfig, 'test-model', defaultMessages, 2000, 0.3, {
          reasoningEffort: effort,
        });

        const body = requestBodyOfCall(0);
        expect(body.reasoning).toEqual({ effort });
        expect(body).not.toHaveProperty('provider');
      }
    );

    it.each([['price'], ['throughput'], ['latency']] as const)(
      'sends provider.sort=%s with allow_fallbacks and never require_parameters',
      async (sort) => {
        mockFetch.mockResolvedValueOnce(mockResponse(successBody));

        await callOpenRouter(defaultConfig, 'judge-model', defaultMessages, 4000, 0.2, {
          reasoningEffort: 'high',
          providerSort: sort,
        });

        const body = requestBodyOfCall(0);
        expect(body.provider).toEqual({ sort, allow_fallbacks: true });
        expect(body.provider).not.toHaveProperty('require_parameters');
        expect(body.reasoning).toEqual({ effort: 'high' });
      }
    );

    it('does not send provider when providerSort is undefined', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(successBody));

      await callOpenRouter(defaultConfig, 'judge-model', defaultMessages, 4000, 0.2, {
        reasoningEffort: 'high',
        providerSort: undefined,
      });

      expect(requestBodyOfCall(0)).not.toHaveProperty('provider');
    });

    it('drops reasoning (keeping provider) and retries when a provider rejects the effort with 400', async () => {
      mockFetch
        .mockResolvedValueOnce(mockResponse({ error: 'reasoning.effort is not supported' }, 400))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'judge-model', defaultMessages, 4000, 0.2, {
        reasoningEffort: 'xhigh',
        providerSort: 'price',
      });
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.content).toBe('Looks good!');
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(requestBodyOfCall(0).reasoning).toEqual({ effort: 'xhigh' });

      const retryBody = requestBodyOfCall(1);
      expect(retryBody).not.toHaveProperty('reasoning');
      expect(retryBody.provider).toEqual({ sort: 'price', allow_fallbacks: true });
      expect(retryBody.max_tokens).toBe(4000);
    });

    it('still fails fast on a 400 when no reasoning was sent', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ error: 'bad provider sort' }, 400));

      await expect(
        callOpenRouter(defaultConfig, 'judge-model', defaultMessages, 4000, 0.2, {
          providerSort: 'price',
        })
      ).rejects.toThrow('OpenRouter API error 400');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('lowers a configured effort to low on an empty-content retry', async () => {
      mockFetch
        .mockResolvedValueOnce(mockResponse(emptyLengthBody))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 2000, 0.3, {
        reasoningEffort: 'high',
        providerSort: 'throughput',
      });
      await vi.runAllTimersAsync();
      await promise;

      expect(requestBodyOfCall(0).reasoning).toEqual({ effort: 'high' });
      const retryBody = requestBodyOfCall(1);
      expect(retryBody.reasoning).toEqual({ effort: 'low' });
      expect(retryBody.max_tokens).toBe(4000);
      expect(retryBody.provider).toEqual({ sort: 'throughput', allow_fallbacks: true });
    });

    it.each([
      ['xhigh', 'medium'],
      ['high', 'medium'],
      ['medium', 'medium'],
      ['low', 'low'],
      ['none', 'none'],
    ] as const)(
      'judge-style retry cap (emptyRetryEffort=medium): configured %s retries at %s',
      async (configured, expected) => {
        mockFetch
          .mockResolvedValueOnce(mockResponse(emptyLengthBody))
          .mockResolvedValueOnce(mockResponse(successBody));

        const promise = callOpenRouter(defaultConfig, 'judge-model', defaultMessages, 4000, 0.2, {
          reasoningEffort: configured,
          providerSort: 'price',
          emptyRetryEffort: 'medium',
        });
        await vi.runAllTimersAsync();
        await promise;

        expect(requestBodyOfCall(0).reasoning).toEqual({ effort: configured });
        expect(requestBodyOfCall(1).reasoning).toEqual({ effort: expected });
      }
    );

    it.each([['xhigh'], ['high'], ['medium'], ['low']] as const)(
      'scanner-style retry (no cap given): configured %s retries at low',
      async (configured) => {
        mockFetch
          .mockResolvedValueOnce(mockResponse(emptyLengthBody))
          .mockResolvedValueOnce(mockResponse(successBody));

        const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 2000, 0.3, {
          reasoningEffort: configured,
        });
        await vi.runAllTimersAsync();
        await promise;

        expect(requestBodyOfCall(1).reasoning).toEqual({ effort: 'low' });
      }
    );

    it('never lowers a configured max_tokens above the retry cap (32000 stays 32000)', async () => {
      mockFetch
        .mockResolvedValueOnce(mockResponse(emptyLengthBody))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'judge-model', defaultMessages, 32000, 0.2, {
        reasoningEffort: 'high',
        emptyRetryEffort: 'medium',
      });
      await vi.runAllTimersAsync();
      await promise;

      expect(requestBodyOfCall(0).max_tokens).toBe(32000);
      expect(requestBodyOfCall(1).max_tokens).toBe(32000);
    });

    it('doubles the new scanner default (8000) up to the 16000 cap on an empty retry', async () => {
      mockFetch
        .mockResolvedValueOnce(mockResponse(emptyLengthBody))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 8000, 0.3, {
        reasoningEffort: 'medium',
      });
      await vi.runAllTimersAsync();
      await promise;

      expect(requestBodyOfCall(1).max_tokens).toBe(16000);
    });

    it('keeps effort none on an empty-content retry instead of enabling reasoning', async () => {
      mockFetch
        .mockResolvedValueOnce(mockResponse(emptyLengthBody))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'test-model', defaultMessages, 2000, 0.3, {
        reasoningEffort: 'none',
      });
      await vi.runAllTimersAsync();
      await promise;

      expect(requestBodyOfCall(1).reasoning).toEqual({ effort: 'none' });
    });

    it('returns only message content — reasoning output never reaches the parsed text', async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse({
          id: 'gen-effort-reasoning',
          choices: [
            {
              message: {
                role: 'assistant',
                content: '[{"file":"a.ts","line":1}]',
                reasoning: 'thinking about [{"file":"leak.ts","line":99}]',
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 50, total_tokens: 60 },
        })
      );

      const result = await callOpenRouter(defaultConfig, 'judge-model', defaultMessages, 4000, 0.2, {
        reasoningEffort: 'high',
      });

      expect(result.content).toBe('[{"file":"a.ts","line":1}]');
      expect(result.content).not.toContain('leak.ts');
    });
  });

  describe('v0.7 time budget, body timeout and token accounting', () => {
    function abortError(): DOMException {
      return new DOMException('This operation was aborted', 'AbortError');
    }

    /** fetch that never answers until its signal aborts. */
    function hangUntilAborted(_url: unknown, init?: RequestInit): Promise<Response> {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(abortError()));
      });
    }

    /**
     * fetch whose headers arrive at once (as OpenRouter's keep-alive
     * whitespace makes them) but whose body never completes unless aborted.
     */
    function headersThenHangingBody(_url: unknown, init?: RequestInit): Promise<Response> {
      const hang = (): Promise<never> =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(abortError()));
        });
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: hang,
        text: hang,
      } as unknown as Response);
    }

    function emptyLengthBody(totalTokens: number): object {
      return {
        id: 'gen-empty',
        choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'length' }],
        usage: { prompt_tokens: totalTokens - 100, completion_tokens: 100, total_tokens: totalTokens },
      };
    }

    function delayedResponse(body: object, delayMs: number): () => Promise<Response> {
      return () =>
        new Promise((resolve) => setTimeout(() => resolve(mockResponse(body)), delayMs));
    }

    it('times out a response whose headers arrived but whose body never completes', async () => {
      mockFetch.mockImplementation(headersThenHangingBody);

      const promise = callOpenRouter(defaultConfig, 'slow-model', defaultMessages, 1000, 0.3, {
        maxTimeoutRetries: 0,
      });
      const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });

      await vi.advanceTimersByTimeAsync(defaultConfig.timeoutMs);
      await assertion;
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('also times out the error-body read of a non-2xx response', async () => {
      mockFetch.mockImplementation((url: unknown, init?: RequestInit) =>
        headersThenHangingBody(url, init).then(
          (r) => ({ ...r, ok: false, status: 503, text: r.text }) as unknown as Response
        )
      );

      const promise = callOpenRouter(defaultConfig, 'slow-model', defaultMessages, 1000, 0.3, {
        maxTimeoutRetries: 0,
      });
      const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });

      await vi.advanceTimersByTimeAsync(defaultConfig.timeoutMs);
      await assertion;
    });

    function emptyBodyWith(completionTokens: number, promptTokens = 45000): object {
      return {
        id: 'gen-empty',
        choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'length' }],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          completion_tokens_details: { reasoning_tokens: completionTokens },
        },
      };
    }

    it('stops retrying once the total budget cannot fit the next backoff', async () => {
      // Each attempt takes 4s and fails with a 503. Budget 10s: attempt 1
      // (0–4s) → 1s backoff → attempt 2 (5–9s) → a 2s backoff no longer fits
      // the remaining 1s → fail, without a 3rd request.
      mockFetch.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve(mockResponse({ error: 'upstream down' }, 503)), 4000)
          )
      );

      const promise = callOpenRouter(defaultConfig, 'flaky/model', defaultMessages, 8000, 0.3, {
        totalTimeoutMs: 10000,
      });
      const assertion = expect(promise).rejects.toBeInstanceOf(OpenRouterTimeBudgetError);

      await vi.advanceTimersByTimeAsync(10000);
      await assertion;
      expect(mockFetch).toHaveBeenCalledTimes(2);

      const error = await promise.catch((e: unknown) => e);
      expect((error as Error).message).toContain('total timeout (10000ms) after 2 attempts');
      expect((error as Error).message).toContain('last error: OpenRouter API error 503');
    });

    it('skips an empty-content retry that cannot finish within the remaining budget', async () => {
      // The v0.7.0 production case: 8000 empty tokens took 221s (~36 tok/s),
      // so the 16000-token retry needs ~442s while only ~379s remain.
      mockFetch.mockImplementation(delayedResponse(emptyBodyWith(7999), 221000));

      const promise = callOpenRouter(defaultConfig, 'xiaomi/slow', defaultMessages, 8000, 0.3, {
        totalTimeoutMs: 600000,
      });
      const caught = promise.catch((e: unknown) => e);

      await vi.advanceTimersByTimeAsync(221000);
      const error = await caught;

      expect(error).toBeInstanceOf(OpenRouterTimeBudgetError);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect((error as Error).message).toContain('total timeout (600000ms) after 1 attempt: ');
      expect((error as Error).message).toContain('a retry at 16000 max_tokens would need ~443s at the observed ~36.2 tokens/s');
      expect((error as Error).message).toContain('only 379s remain');
      expect((error as Error).message).toContain('last error: OpenRouter returned empty response');
      // The empty attempt was billed.
      expect(getTokensUsed(error)).toBe(45000 + 7999);
      expect(logger.warn).toHaveBeenCalledWith(
        'Skipping empty-content retry: it cannot finish within the time budget',
        expect.objectContaining({ model: 'xiaomi/slow', nextMaxTokens: 16000 })
      );
    });

    it('still retries an empty response when the retry fits the remaining budget', async () => {
      // judge-scan case from the same run: 16000 empty tokens in 107s, retry
      // at 16000 needs ~108s with ~492s left → retried, and succeeds.
      mockFetch
        .mockImplementationOnce(delayedResponse(emptyBodyWith(16000), 107000))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'gemini/judge', defaultMessages, 16000, 0.3, {
        totalTimeoutMs: 600000,
        reasoningEffort: 'high',
        emptyRetryEffort: 'medium',
      });
      await vi.advanceTimersByTimeAsync(107000);
      await vi.advanceTimersByTimeAsync(1000);

      await expect(promise).resolves.toMatchObject({
        content: 'Looks good!',
        afterEmptyRetry: true,
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('does not judge retry feasibility without a time budget', async () => {
      mockFetch
        .mockImplementationOnce(delayedResponse(emptyBodyWith(7999), 221000))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'xiaomi/slow', defaultMessages, 8000);
      await vi.advanceTimersByTimeAsync(221000);
      await vi.advanceTimersByTimeAsync(1000);

      await expect(promise).resolves.toMatchObject({ content: 'Looks good!' });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('does not mark a first-attempt result as afterEmptyRetry', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(successBody));

      const result = await callOpenRouter(defaultConfig, 'model', defaultMessages, 8000);
      expect(result.afterEmptyRetry).toBeUndefined();
    });

    it('shrinks the attempt timeout to the remaining budget and fails without a retry', async () => {
      mockFetch.mockImplementation(hangUntilAborted);

      const promise = callOpenRouter(
        { ...defaultConfig, timeoutMs: 600000 },
        'stuck-model',
        defaultMessages,
        1000,
        0.3,
        { totalTimeoutMs: 5000 }
      );
      const assertion = expect(promise).rejects.toBeInstanceOf(OpenRouterTimeBudgetError);

      await vi.advanceTimersByTimeAsync(4999);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await assertion;
      // The budget-cut timeout is final — no timeout retry.
      await vi.advanceTimersByTimeAsync(60000);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('a call that fits its budget behaves exactly as before', async () => {
      mockFetch
        .mockResolvedValueOnce(mockResponse(emptyLengthBody(8100)))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'model', defaultMessages, 8000, 0.3, {
        totalTimeoutMs: 600000,
      });
      await vi.runAllTimersAsync();

      await expect(promise).resolves.toMatchObject({ content: 'Looks good!' });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('sums the tokens of every attempt into a successful result', async () => {
      mockFetch
        .mockResolvedValueOnce(mockResponse(emptyLengthBody(8100)))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'model', defaultMessages, 8000);
      await vi.runAllTimersAsync();

      // 8100 (empty attempt) + 15 (successful attempt)
      expect((await promise).tokensUsed).toBe(8115);
    });

    it('attaches the tokens of every attempt to the final error', async () => {
      mockFetch.mockImplementation(async () => mockResponse(emptyLengthBody(500)));

      const promise = callOpenRouter(defaultConfig, 'model', defaultMessages, 8000);
      const caught = promise.catch((e: unknown) => e);
      await vi.runAllTimersAsync();

      const error = await caught;
      expect(error).toBeInstanceOf(OpenRouterEmptyError);
      expect(getTokensUsed(error)).toBe(4 * 500);
    });

    it('getTokensUsed returns 0 for errors without a count and for non-errors', () => {
      expect(getTokensUsed(new Error('x'))).toBe(0);
      expect(getTokensUsed('x')).toBe(0);
      expect(getTokensUsed(undefined)).toBe(0);
    });

    it('treats empty content + stop as a failure when usage reports reasoning tokens', async () => {
      // Without the reasoning text (e.g. omitted by the provider) this used to
      // read as a legitimate "nothing to report" completion.
      const hiddenReasoningBody = {
        id: 'gen-hidden',
        choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 900,
          total_tokens: 1000,
          completion_tokens_details: { reasoning_tokens: 900 },
        },
      };
      mockFetch.mockImplementation(async () => mockResponse(hiddenReasoningBody));

      const promise = callOpenRouter(defaultConfig, 'model', defaultMessages, 8000);
      const caught = promise.catch((e: unknown) => e);
      await vi.runAllTimersAsync();

      const error = await caught;
      expect(error).toBeInstanceOf(OpenRouterEmptyError);
      expect((error as Error).message).toContain('reasoning_tokens=900');
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('still accepts empty content + stop with zero reasoning tokens as a legitimate empty completion', async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse({
          id: 'gen-legit',
          choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 1,
            total_tokens: 101,
            completion_tokens_details: { reasoning_tokens: 0 },
          },
        })
      );

      const result = await callOpenRouter(defaultConfig, 'model', defaultMessages, 8000);
      expect(result).toMatchObject({ content: '', emptyReason: 'stop' });
    });

    it('classifies a 200 carrying only an error body by its embedded code and retries it', async () => {
      mockFetch
        .mockResolvedValueOnce(
          mockResponse({ id: 'gen-err', error: { code: 502, message: 'Provider returned error' } })
        )
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'model', defaultMessages, 1000);
      await vi.runAllTimersAsync();

      await expect(promise).resolves.toMatchObject({ content: 'Looks good!' });
      expect(logger.warn).toHaveBeenCalledWith(
        'OpenRouter retryable error 502, retrying...',
        expect.objectContaining({ model: 'model' })
      );
    });

    it('fails fast on a 200 carrying a non-retryable error body', async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse({ id: 'gen-err', error: { code: 400, message: 'bad input' } })
      );

      await expect(
        callOpenRouter(defaultConfig, 'model', defaultMessages, 1000)
      ).rejects.toThrow('OpenRouter API error 400: bad input');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('names the model, the attempt duration and the next effort in empty-retry warnings', async () => {
      mockFetch
        .mockResolvedValueOnce(mockResponse(emptyLengthBody(8100)))
        .mockResolvedValueOnce(mockResponse(successBody));

      const promise = callOpenRouter(defaultConfig, 'xiaomi/mimo', defaultMessages, 8000, 0.3, {
        reasoningEffort: 'medium',
        totalTimeoutMs: 600000,
      });
      await vi.runAllTimersAsync();
      await promise;

      expect(logger.warn).toHaveBeenCalledWith(
        'OpenRouter returned empty content, retrying with adjusted request',
        expect.objectContaining({
          model: 'xiaomi/mimo',
          attempt: 1,
          maxAttempts: 4,
          attemptDurationMs: expect.any(Number),
          remainingBudgetMs: expect.any(Number),
          nextMaxTokens: 16000,
          nextReasoningEffort: 'low',
        })
      );
    });
  });
});
