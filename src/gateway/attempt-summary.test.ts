import { describe, expect, it } from 'vitest';
import { summarizeProviderAttempts } from './attempt-summary';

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
