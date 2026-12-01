// Ported from LLM Router's packages/core/src/gateway/http/error-detail.ts; both must return the same text for the same attempts.

const attemptMessageLimit = 200;
const attemptLabelLimit = 60;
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
  const raw = record.raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = parseSseErrorPayload(raw);
    const fromStream = parsed ? describeDetailError(parsed) : undefined;
    return fromStream ?? raw.trim().slice(0, attemptMessageLimit);
  }
  return undefined;
}

// The reason keeps every part a body gives: its own code (or type), the code (or type) of a nested `error` object one level
// down, and one message. Only a top-level label of plain "error", as Anthropic sends, gives way to the nested one.
function describeDetailError(record: Record<string, unknown>): string | undefined {
  const ownMessage = trimmedString(record.message);
  const nested = record.error;
  const inner = !ownMessage && typeof nested === 'object' && nested !== null && !Array.isArray(nested)
    ? nested as Record<string, unknown>
    : undefined;
  const message = ownMessage || trimmedString(inner?.message) || trimmedString(nested) || trimmedString(record.detail);
  const label = detailLabel(record);
  const innerLabel = inner && detailLabel(inner);
  const labels = label === innerLabel || (inner && label === 'error') ? [innerLabel] : [label, innerLabel];
  const reason = [...labels, labels.includes(message) ? '' : message].filter(Boolean).join(': ') || label;
  return reason?.slice(0, attemptMessageLimit);
}

// Cut so that two labels cannot push the message past the limit.
function detailLabel(record: Record<string, unknown>): string | undefined {
  return (primitiveLabel(record.code) ?? primitiveLabel(record.type))?.slice(0, attemptLabelLimit);
}

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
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

const claudeContextLimitMessagePrefix = 'input length and `max_tokens` exceed context limit:';

type ContextLimitCounts = {
  contextLimit: number;
  inputTokens: number;
  maxTokens: number;
};

// Claude Code retries with a smaller max_tokens only on Anthropic's own context-limit wording.
export function finalAttemptContextLimitMessage(attempts: unknown[]): string | undefined {
  const finalAttempt = attempts[attempts.length - 1];
  if (typeof finalAttempt !== 'object' || finalAttempt === null || Array.isArray(finalAttempt)) {
    return undefined;
  }
  for (const message of contextLimitCandidateMessages(finalAttempt as ProviderAttempt)) {
    const counts = parseContextLimitCounts(message);
    if (counts) {
      return `${claudeContextLimitMessagePrefix} ${counts.inputTokens} + ${counts.maxTokens} > ${counts.contextLimit}`;
    }
  }
  return undefined;
}

function contextLimitCandidateMessages(attempt: ProviderAttempt): string[] {
  const candidates: unknown[] = [];
  if (typeof attempt.details === 'object' && attempt.details !== null && !Array.isArray(attempt.details)) {
    const details = attempt.details as Record<string, unknown>;
    candidates.push(details.message);
    if (typeof details.error === 'object' && details.error !== null && !Array.isArray(details.error)) {
      candidates.push((details.error as Record<string, unknown>).message);
    } else {
      candidates.push(details.error);
    }
    candidates.push(details.raw);
  }
  candidates.push(attempt.message);

  return [...new Set(candidates
    .filter((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0)
    .map((candidate) => candidate.trim()))];
}

function parseContextLimitCounts(message: string): ContextLimitCounts | undefined {
  const canonical = /input length and\s+[`'"]?max_tokens[`'"]?\s+exceed context limit:\s*([\d,_]+)\s*\+\s*([\d,_]+)\s*>\s*([\d,_]+)/i.exec(message);
  if (canonical) {
    return validContextLimitCounts(canonical[1], canonical[2], canonical[3]);
  }

  const limitMatch = /maximum\s+context(?:\s+(?:length|window))?\s+(?:is|of|:)\s*([\d,_]+)\s+tokens?/i.exec(message);
  if (!limitMatch) {
    return undefined;
  }

  // The lookbehind starts a match only where a number starts, so a long number is scanned once, not from each digit.
  const messageParts = /(?<![\d,_])([\d,_]+)(?:\s+tokens?)?\s+(?:from|in)\s+(?:(?:the|your)\s+)?(?:input\s+)?(?:messages?|prompt)\s*(?:,|;|and)\s*([\d,_]+)(?:\s+tokens?)?\s+(?:for|in)\s+(?:(?:the|your)\s+)?completion/i.exec(message);
  const explicitParts = /input(?:\s+(?:token count|length|tokens))?\s*(?:is|of|:|=)\s*([\d,_]+)(?:\s+tokens?)?[\s\S]{0,200}?[`'"]?max_tokens[`'"]?\s*(?:is|of|:|=)\s*([\d,_]+)/i.exec(message);
  const parts = messageParts ?? explicitParts;
  if (!parts) {
    return undefined;
  }
  return validContextLimitCounts(parts[1], parts[2], limitMatch[1]);
}

function validContextLimitCounts(
  inputTokensText: string,
  maxTokensText: string,
  contextLimitText: string
): ContextLimitCounts | undefined {
  const inputTokens = parseTokenCount(inputTokensText);
  const maxTokens = parseTokenCount(maxTokensText);
  const contextLimit = parseTokenCount(contextLimitText);
  if (
    inputTokens === undefined ||
    maxTokens === undefined ||
    contextLimit === undefined ||
    contextLimit <= 0 ||
    inputTokens <= contextLimit - maxTokens
  ) {
    return undefined;
  }
  return { contextLimit, inputTokens, maxTokens };
}

function parseTokenCount(value: string): number | undefined {
  const parsed = Number(value.replace(/[,_]/g, ''));
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}
