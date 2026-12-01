import type { GatewayConfig, Provider, ProviderConfig } from '../types';
import { providerFromProviderType, readFirstNonEmptyString, trimTrailingSlash } from '../utils';
import { recordProviderHealthFailure, recordProviderHealthResponse } from './provider-health';
import { sanitizeUrlForLog, upstreamRedirectMessage } from '../upstream/client';

export interface ProviderHealthCheckResult {
  provider: Provider;
  providerName: string;
  ok: boolean;
  statusCode?: number;
  latencyMs: number;
  checkedAt: string;
  health: ProviderConfig['health'];
  endpoint?: string;
  error?: string;
}

interface HealthCheckRequest {
  url: string;
  headers: Record<string, string>;
}

interface HealthCheckOptions {
  timeoutMs?: number;
}

export async function checkProviderHealth(
  providerConfig: ProviderConfig,
  config: GatewayConfig,
  options: HealthCheckOptions = {}
): Promise<ProviderHealthCheckResult> {
  const provider = providerFromProviderType(providerConfig.type);
  const requestResult = buildHealthCheckRequest(providerConfig, config, provider);
  const startedAt = Date.now();

  if (!requestResult.ok) {
    recordProviderHealthFailure(providerConfig, 0, new Date(), config.providerHealthCheck?.storage);
    return {
      provider,
      providerName: providerConfig.name,
      ok: false,
      latencyMs: 0,
      checkedAt: providerConfig.health?.checkedAt || new Date().toISOString(),
      health: providerConfig.health,
      error: requestResult.error
    };
  }

  const timeoutMs = normalizeTimeoutMs(options.timeoutMs ?? config.upstreamTimeoutMs);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(requestResult.value.url, {
      method: 'GET',
      headers: requestResult.value.headers,
      redirect: 'manual',
      signal: controller.signal
    });
    const latencyMs = Date.now() - startedAt;
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    if (location !== null) {
      // Recorded as the 502 a model request gets for a redirect, so both paths give the provider one state.
      recordProviderHealthResponse(providerConfig, 502, latencyMs, new Date(), config.providerHealthCheck?.storage);
      return {
        provider,
        providerName: providerConfig.name,
        ok: false,
        statusCode: response.status,
        latencyMs: providerConfig.health?.latencyMs ?? latencyMs,
        checkedAt: providerConfig.health?.checkedAt || new Date().toISOString(),
        health: providerConfig.health,
        endpoint: sanitizeUrlForLog(requestResult.value.url),
        error: upstreamRedirectMessage(response.status, location, requestResult.value.url)
      };
    }
    recordProviderHealthResponse(providerConfig, response.status, latencyMs, new Date(), config.providerHealthCheck?.storage);

    return {
      provider,
      providerName: providerConfig.name,
      ok: response.ok,
      statusCode: response.status,
      latencyMs: providerConfig.health?.latencyMs ?? latencyMs,
      checkedAt: providerConfig.health?.checkedAt || new Date().toISOString(),
      health: providerConfig.health,
      endpoint: sanitizeUrlForLog(requestResult.value.url)
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    recordProviderHealthFailure(providerConfig, latencyMs, new Date(), config.providerHealthCheck?.storage);
    return {
      provider,
      providerName: providerConfig.name,
      ok: false,
      latencyMs: providerConfig.health?.latencyMs ?? latencyMs,
      checkedAt: providerConfig.health?.checkedAt || new Date().toISOString(),
      health: providerConfig.health,
      endpoint: sanitizeUrlForLog(requestResult.value.url),
      // fetch quotes the address it refuses, with its key.
      error: (error instanceof Error ? error.message : String(error)).replaceAll(requestResult.value.url, sanitizeUrlForLog(requestResult.value.url))
    };
  } finally {
    clearTimeout(timeout);
  }
}

function buildHealthCheckRequest(
  providerConfig: ProviderConfig,
  config: GatewayConfig,
  provider: Provider
): { ok: true; value: HealthCheckRequest } | { ok: false; error: string } {
  if (provider === 'openai') {
    const apiKey = providerConfig.apikey || config.openaiApiKey || process.env.OPENAI_API_KEY;
    if (!apiKey) {
      return { ok: false, error: 'OPENAI_API_KEY is missing.' };
    }

    return {
      ok: true,
      value: {
        url: `${trimTrailingSlash(providerConfig.baseurl || config.openaiBaseUrl)}/models`,
        headers: {
          authorization: `Bearer ${apiKey}`
        }
      }
    };
  }

  if (provider === 'anthropic') {
    const apiKey = providerConfig.apikey || config.anthropicApiKey || process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      return { ok: false, error: 'ANTHROPIC_API_KEY is missing.' };
    }

    return {
      ok: true,
      value: {
        url: `${trimTrailingSlash(providerConfig.baseurl || config.anthropicBaseUrl)}/v1/models`,
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': process.env.ANTHROPIC_VERSION || '2023-06-01'
        }
      }
    };
  }

  if (provider === 'xai') {
    const apiKey = providerConfig.apikey || process.env.XAI_API_KEY;
    if (!apiKey) {
      return { ok: false, error: 'XAI_API_KEY is missing.' };
    }

    return {
      ok: true,
      value: {
        url: `${trimTrailingSlash(
          providerConfig.baseurl || process.env.XAI_BASE_URL || 'https://api.x.ai/v1'
        )}/models`,
        headers: {
          authorization: `Bearer ${apiKey}`
        }
      }
    };
  }

  const apiKey = readFirstNonEmptyString(
    providerConfig.apikey,
    config.geminiApiKey,
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_AI_KEY,
    process.env.GOOGLE_API_KEY
  );
  if (!apiKey) {
    return { ok: false, error: 'GEMINI_API_KEY is missing.' };
  }

  const address = `${trimTrailingSlash(providerConfig.baseurl || config.geminiBaseUrl)}/${config.geminiApiVersion}/models`;
  if (!URL.canParse(address)) {
    return { ok: false, error: 'The base URL cannot be read.' };
  }
  const url = new URL(address);
  url.searchParams.set('key', apiKey);
  return {
    ok: true,
    value: {
      url: url.toString(),
      headers: {}
    }
  };
}

function normalizeTimeoutMs(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 15000;
  }

  return Math.max(1, Math.min(Math.trunc(value), 30000));
}
