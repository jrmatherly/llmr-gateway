// Ported from LLM Router's packages/core/src/gateway/http/error-detail.ts; both must return the same text for the same attempts.

const attemptMessageLimit = 200;
const attemptCountLimit = 8;
const attemptSummarySpacing = ' | ';

const genericAttemptMessages = new Set(['upstream request failed', 'upstream request failed.']);

type ProviderAttempt = {
  details?: unknown;
  message?: unknown;
  stage?: unknown;
  status?: unknown;
  provider?: unknown;
  provider_name?: unknown;
  model?: unknown;
};

export function summarizeProviderAttempts(attempts: unknown[]): string | undefined {
  const summaries: string[] = [];
  for (const attempt of attempts.slice(0, attemptCountLimit)) {
    if (typeof attempt !== 'object' || attempt === null) {
      continue;
    }
    const summary = formatAttemptSummary(attempt as ProviderAttempt);
    if (summary) {
      summaries.push(summary);
    }
  }
  return summaries.length > 0 ? summaries.join(attemptSummarySpacing) : undefined;
}

function formatAttemptSummary(attempt: ProviderAttempt): string | undefined {
  const stage = primitiveLabel(attempt.stage);
  const status = primitiveLabel(attempt.status);
  const message = attemptSummaryMessage(attempt);
  if (!stage && !status && !message) {
    return undefined;
  }
  const provider = primitiveLabel(attempt.provider_name) ?? primitiveLabel(attempt.provider);
  const model = primitiveLabel(attempt.model);
  const target = [provider, model].filter(Boolean).map((value) => value!.replace(/[\r\n\t]/g, ' ').slice(0, 100)).join('/');
  const label = [target, stage, status].filter(Boolean).join('|');
  return label ? `[${label}] ${message ?? ''}`.trim() : (message ?? '');
}

// A generic wrapper message ("Upstream request failed.") gives way to the upstream cause in `details`.
function attemptSummaryMessage(attempt: ProviderAttempt): string | undefined {
  const message = typeof attempt.message === 'string' && attempt.message.trim()
    ? attempt.message.trim().slice(0, attemptMessageLimit)
    : undefined;
  if (message && !isGenericAttemptMessage(message)) {
    return message;
  }
  const detailed = extractAttemptDetailMessage(attempt.details);
  return detailed ?? message;
}

function isGenericAttemptMessage(message: string): boolean {
  return genericAttemptMessages.has(message.trim().toLowerCase());
}

function extractAttemptDetailMessage(details: unknown): string | undefined {
  if (typeof details !== 'object' || details === null || Array.isArray(details)) {
    return undefined;
  }
  const record = details as Record<string, unknown>;
  const direct = describeDetailError(record);
  if (direct) {
    return direct;
  }
  if (typeof record.error === 'object' && record.error !== null && !Array.isArray(record.error)) {
    const nested = describeDetailError(record.error as Record<string, unknown>);
    if (nested) return nested;
  }
  if (typeof record.error === 'string' && record.error.trim()) return record.error.trim().slice(0, attemptMessageLimit);
  if (typeof record.detail === 'string' && record.detail.trim()) return record.detail.trim().slice(0, attemptMessageLimit);
  const raw = record.raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = parseSseErrorPayload(raw);
    const fromStream = parsed ? describeDetailError(parsed) : undefined;
    return fromStream ?? raw.trim().slice(0, attemptMessageLimit);
  }
  return undefined;
}

function describeDetailError(record: Record<string, unknown>): string | undefined {
  const message = typeof record.message === 'string' ? record.message.trim() : '';
  const code = primitiveLabel(record.code) ?? primitiveLabel(record.type);
  if (message && code) {
    return `${code}: ${message}`.slice(0, attemptMessageLimit);
  }
  if (message) {
    return message.slice(0, attemptMessageLimit);
  }
  return code;
}

function parseSseErrorPayload(raw: string): Record<string, unknown> | undefined {
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) {
      continue;
    }
    const body = trimmed.slice('data:'.length).trim();
    if (!body || body === '[DONE]') {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(body);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function primitiveLabel(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return undefined;
}
