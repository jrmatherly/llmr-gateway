import { describe, expect, it } from 'vitest';
import { finalAttemptContextLimitMessage, summarizeProviderAttempts } from './attempt-summary';

describe('summarizeProviderAttempts', () => {
  it('labels each attempt by provider name, stage and status', () => {
    expect(summarizeProviderAttempts([
      { provider: 'anthropic', provider_name: 'Provider', stage: 'upstream', status: 429, message: 'Too many requests' },
      { provider: 'openai', stage: 'model_resolution', status: 400, message: 'Model "x" is not configured.' }
    ])).toBe('[Provider|upstream|429] Too many requests | [openai|model_resolution|400] Model "x" is not configured.');
  });

  it('returns nothing for no attempts', () => {
    expect(summarizeProviderAttempts([])).toBeUndefined();
  });
});

describe('finalAttemptContextLimitMessage', () => {
  it('translates the issue 1799 vLLM context-limit error', () => {
    const upstreamMessage = "Requested token count exceeds the model's maximum context length of 262144 tokens. "
      + 'You requested a total of 262462 tokens: 230462 tokens from the input messages and 32000 tokens for the completion.';
    expect(finalAttemptContextLimitMessage([
      { details: { message: upstreamMessage, object: 'error', type: 'BadRequestError' }, message: 'Upstream request failed.', status: 400 }
    ])).toBe('input length and `max_tokens` exceed context limit: 230462 + 32000 > 262144');
  });

  it.each([
    {
      expected: 'input length and `max_tokens` exceed context limit: 8000 + 1000 > 8192',
      message: "This model's maximum context length is 8,192 tokens. However, you requested 9,000 tokens "
        + '(8,000 in the messages, 1,000 in the completion).'
    },
    {
      expected: 'input length and `max_tokens` exceed context limit: 4851 + 509 > 4097',
      message: "litellm.BadRequestError: ContextWindowExceededError: This model's maximum context length is "
        + '4097 tokens, however you requested 5360 tokens (4851 in your prompt; 509 for the completion).'
    },
    {
      expected: 'input length and `max_tokens` exceed context limit: 130000 + 4096 > 131072',
      message: 'ContextWindowExceededError: maximum context window is 131072 tokens. '
        + 'The input length is 130000 tokens and max_tokens is 4096.'
    }
  ])('translates a common OpenAI or LiteLLM format: $expected', ({ expected, message }) => {
    expect(finalAttemptContextLimitMessage([
      { details: { error: { message } }, message: 'Upstream request failed.', status: 400 }
    ])).toBe(expected);
  });

  it('keeps the canonical form from an attempt message', () => {
    const message = 'input length and `max_tokens` exceed context limit: 230462 + 32000 > 262144';
    expect(finalAttemptContextLimitMessage([{ message, status: 400 }])).toBe(message);
  });

  it('reads only the final attempt', () => {
    expect(finalAttemptContextLimitMessage([
      {
        details: {
          message: "Requested token count exceeds the model's maximum context length of 1000 tokens. "
            + 'You requested a total of 1100 tokens: 900 tokens from the input messages and 200 tokens for the completion.'
        },
        message: 'Upstream request failed.',
        status: 400
      },
      { details: { message: 'invalid api-key', type: 'authentication_error' }, message: 'Upstream request failed.', status: 403 }
    ])).toBeUndefined();
  });

  it('reads the counts from a message with a very long number', () => {
    const message = "This model's maximum context length is 8192 tokens. Model " + '1'.repeat(200_000)
      + ' rejected the request: you requested 9000 tokens (8000 in the messages, 1000 in the completion).';
    const started = performance.now();
    const translated = finalAttemptContextLimitMessage([{ message, status: 400 }]);
    // The bound sits far above one scan of the number and far below rescanning it from every digit.
    expect(performance.now() - started).toBeLessThan(1000);
    expect(translated).toBe('input length and `max_tokens` exceed context limit: 8000 + 1000 > 8192');
  });

  it('does not translate inconsistent counts', () => {
    expect(finalAttemptContextLimitMessage([
      {
        details: {
          message: "This model's maximum context length is 10000 tokens. However, you requested 5000 tokens "
            + '(4000 in the messages, 1000 in the completion).'
        },
        message: 'Upstream request failed.',
        status: 400
      }
    ])).toBeUndefined();
  });
});
