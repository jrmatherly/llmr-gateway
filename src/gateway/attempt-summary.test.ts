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

describe('summarizeProviderAttempts with upstream error bodies', () => {
  it.each([
    ['Anthropic', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' }, request_id: 'req_1' }, 'overloaded_error: Overloaded'],
    ['Anthropic with details', { type: 'error', error: { type: 'rate_limit_error', message: 'You have reached your API usage limits', details: { error_code: 'enforced_spend_limit_reached' } }, request_id: 'req_1' }, 'rate_limit_error: You have reached your API usage limits'],
    ['OpenAI', { error: { message: 'Invalid model', type: 'invalid_request_error', param: 'model', code: 'model_not_found' } }, 'model_not_found: Invalid model'],
    ['OpenAI without a code', { error: { message: 'Rate limit reached', type: 'requests', param: null, code: null } }, 'requests: Rate limit reached'],
    ['OpenAI Responses', { error: { message: 'Unsupported parameter', type: 'invalid_request_error', param: 'temperature', code: 'unsupported_parameter' } }, 'unsupported_parameter: Unsupported parameter'],
    ['Azure OpenAI', { error: { message: 'Filtered', param: 'prompt', code: 'content_filter', status: 400, innererror: { code: 'ResponsibleAIPolicyViolation' } } }, 'content_filter: Filtered'],
    ['Gemini and Vertex', { error: { code: 400, message: 'API key not valid.', status: 'INVALID_ARGUMENT', details: [] } }, '400: API key not valid.'],
    ['Gemini Interactions', { error: { code: 'invalid_request', message: 'The value is not supported' } }, 'invalid_request: The value is not supported'],
    ['Bedrock', { message: 'Model access denied.' }, 'Model access denied.'],
    ['an error nested two levels deep', { error: { error: { type: 'deep_type', message: 'Deep' } } }, 'Upstream request failed.'],
    ['a code beside a nested type', { code: 'insufficient_quota', error: { type: 'server_error' } }, 'insufficient_quota: server_error'],
    ['a status beside a nested type', { code: 429, error: { type: 'rate_limit_error', message: 'Slow down' } }, '429: rate_limit_error: Slow down'],
    ['a code beside a nested code', { code: 'bad_request', error: { code: 'context_length_exceeded', message: 'Too long' } }, 'bad_request: context_length_exceeded: Too long'],
    ['a type beside a nested code', { type: 'rate_limit_exceeded', error: { code: 'too_many_tokens' } }, 'rate_limit_exceeded: too_many_tokens'],
    ['the same code at both levels', { code: 'overloaded', error: { code: 'overloaded', message: 'Busy' } }, 'overloaded: Busy'],
    ['a bare type beside a nested type', { type: 'error', error: { type: 'overloaded_error' } }, 'overloaded_error'],
    ['a type beside an empty nested error', { type: 'rate_limited', error: {} }, 'rate_limited'],
    ['a type and a message beside a nested error', { type: 'top_type', message: 'Top', error: { type: 'nested_type', message: 'Nested' } }, 'top_type: Top'],
    ['xAI', { code: 'Client specified an invalid argument', error: 'Incorrect API key provided' }, 'Client specified an invalid argument: Incorrect API key provided'],
    ['a code beside a detail', { code: 'validation_error', detail: 'Validation failed' }, 'validation_error: Validation failed'],
    ['a code longer than a label may be', { code: 'c'.repeat(500) }, 'c'.repeat(60)],
    ['two long labels before a message', { code: 'a'.repeat(190), error: { code: 'b'.repeat(190), message: 'Still shown' } }, `${'a'.repeat(60)}: ${'b'.repeat(60)}: Still shown`],
    ['a type equal to its error string', { type: 'overloaded', error: 'overloaded' }, 'overloaded'],
    ['a bare type beside a nested message', { type: 'error', error: { message: 'Overloaded' } }, 'Overloaded'],
    ['a bare type beside an empty nested error', { type: 'error', error: {} }, 'error'],
    ['a body with its own message and a nested error', { code: 'top_code', message: 'Top', error: { type: 'nested_type', message: 'Nested' } }, 'top_code: Top'],
    ['OpenRouter', { error: { code: 402, message: 'Insufficient credits', metadata: {} } }, '402: Insufficient credits'],
    ['Mistral', { object: 'error', message: 'Invalid model: x', type: 'invalid_request_error', param: 'model', code: 'unknown_model' }, 'unknown_model: Invalid model: x'],
    ['Mistral 422', { detail: 'Validation failed' }, 'Validation failed'],
    ['Groq', { error: { message: 'Model decommissioned', type: 'invalid_request_error' } }, 'invalid_request_error: Model decommissioned'],
    ['Ollama', { error: 'model "x" not found' }, 'model "x" not found'],
    ['an Anthropic SSE error frame', { raw: 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n' }, 'overloaded_error: Overloaded'],
    ['an OpenAI Responses SSE error frame', { raw: 'event: error\ndata: {"type":"error","code":"ERR_X","message":"Went wrong","param":null,"sequence_number":1}\n\n' }, 'ERR_X: Went wrong']
  ])('%s: the summary gives its reason', (_name, details, reason) => {
    expect(summarizeProviderAttempts([{ provider_name: 'P', stage: 'upstream_response', status: 400, message: 'Upstream request failed.', details }]))
      .toBe(`[P|upstream_response|400] ${reason}`);
  });
});
