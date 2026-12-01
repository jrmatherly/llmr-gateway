import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callUpstream, sanitizeUrlForLog } from './client';
import { checkProviderHealth } from '../gateway/provider-health-check';
import type { GatewayConfig, ProviderConfig } from '../types';

// The shared setup maps undici's fetch to the global one; these tests need the fetch the gateway ships.
vi.unmock('undici');

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function redirectToCanary(status: number, location?: (canary: string) => string) {
  const hits: http.IncomingHttpHeaders[] = [];
  const canary = await serve((req, res) => {
    hits.push(req.headers);
    res.end('{}');
  });
  const upstream = await serve((req, res) => {
    req.resume();
    res.writeHead(status, { location: location ? location(canary) : `${canary}/v1/chat/completions` });
    res.end('moved');
  });
  return { canary, hits, upstream };
}

describe('upstream redirects', () => {
  it.each(
    [301, 302, 303, 307, 308].flatMap((status) => [[status, 0], [status, 5000]])
  )('answers a %i to another host with a 502 and sends nothing there (timeout %i)', async (status, timeoutMs) => {
    const { canary, hits, upstream } = await redirectToCanary(status);
    const response = await callUpstream(
      `${upstream}/v1/chat/completions`,
      { 'content-type': 'application/json', 'x-custom-token': 'secret', 'chatgpt-account-id': 'acct' },
      { model: 'm' },
      timeoutMs
    );

    expect(hits).toEqual([]);
    expect(response.status).toBe(502);
    expect(response.headers.get('location')).toBeNull();
    expect(await response.json()).toEqual({
      error: {
        type: 'upstream_redirect',
        message: `HTTP ${status} redirect to ${canary} not followed. If that is the provider's address, set it as the base URL.`
      }
    });
  });

  it('does not follow a redirect to the same host either', async () => {
    let calls = 0;
    const upstream = await serve((req, res) => {
      req.resume();
      calls += 1;
      res.writeHead(307, { location: '/v1/other?token=abc' });
      res.end();
    });
    const response = await callUpstream(`${upstream}/v1/chat/completions`, {}, { model: 'm' }, 0);
    const text = await response.text();

    expect(calls).toBe(1);
    expect(response.status).toBe(502);
    expect(text).toContain(`HTTP 307 redirect to ${upstream}/v1/other not followed.`);
    expect(text).not.toContain('token=abc');
  });

  it.each(['http://[', 'data:text/plain,x'])('names the redirect target %s as another address', async (location) => {
    const { upstream } = await redirectToCanary(302, () => location);
    const response = await callUpstream(`${upstream}/v1/x`, {}, { model: 'm' }, 0);

    expect(response.status).toBe(502);
    expect(await response.text()).toContain('HTTP 302 redirect to another address not followed.');
  });

  it('names no path or query of the redirect target', async () => {
    const { upstream } = await redirectToCanary(302, (canary) => `${canary}/signed?token=abc`);
    const response = await callUpstream(`${upstream}/v1/x`, {}, { model: 'm' }, 0);

    expect(await response.text()).not.toContain('token=abc');
  });

  it.each([0, 5000])('closes the connection of a redirect whose body never ends (timeout %i)', async (timeoutMs) => {
    let closed: () => void = () => undefined;
    const connectionClosed = new Promise<void>((resolve) => { closed = resolve; });
    const upstream = await serve((req, res) => {
      req.resume();
      res.on('close', closed);
      res.writeHead(307, { location: 'http://127.0.0.1:9/x' });
      res.write('moved');
    });
    const response = await callUpstream(`${upstream}/v1/x`, {}, { model: 'm' }, timeoutMs);

    expect(response.status).toBe(502);
    await connectionClosed;
  }, 3000);

  it('logs a redirect it does not follow', async () => {
    const { upstream } = await redirectToCanary(307);
    const warnings: unknown[][] = [];
    const logger = { info: () => undefined, warn: (...args: unknown[]) => warnings.push(args) };
    await callUpstream(`${upstream}/v1/x`, {}, { model: 'm' }, 0, undefined, { logger } as never);

    expect(warnings).toEqual([[expect.objectContaining({ status: 307 }), 'Upstream redirect not followed.']]);
  });

  it('does not retry a redirect even when 502 is a retry status', async () => {
    let calls = 0;
    const upstream = await serve((req, res) => {
      req.resume();
      calls += 1;
      res.writeHead(307, { location: 'http://127.0.0.1:9/x' });
      res.end();
    });
    const response = await callUpstream(`${upstream}/v1/x`, {}, { model: 'm' }, 0, undefined, undefined, {
      enabled: true,
      maxAttempts: 3,
      baseDelayMs: 1,
      retryStatusCodes: [502]
    });

    expect(response.status).toBe(502);
    expect(calls).toBe(1);
  });

  it('the provider health check does not follow a redirect with the key', async () => {
    const { canary, hits, upstream } = await redirectToCanary(307);
    const providerConfig = { name: 'stub', type: 'anthropic_messages', baseurl: upstream, apikey: 'secret' } as unknown as ProviderConfig;
    const result = await checkProviderHealth(providerConfig, {} as GatewayConfig, { timeoutMs: 5000 });

    expect(hits).toEqual([]);
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(307);
    expect(result.error).toBe(`HTTP 307 redirect to ${canary} not followed. If that is the provider's address, set it as the base URL.`);
    expect(providerConfig.health).toMatchObject({ status: 'degraded', available: true });
  });

  it.each([
    ['answers', 200, (upstream: string) => upstream],
    ['redirects', 307, (upstream: string) => upstream],
    ['cannot be called', 200, (upstream: string) => upstream.replace('http://', 'http://user:pass-word@')]
  ])('a provider health check that %s returns no key or password', async (_name, status, baseurl) => {
    const upstream = await serve((_req, res) => {
      res.writeHead(status, status === 307 ? { location: 'http://127.0.0.1:9/x' } : {});
      res.end('{}');
    });
    const result = await checkProviderHealth(
      { name: 'stub', type: 'gemini', baseurl: baseurl(upstream), apikey: 'secret-key' } as unknown as ProviderConfig,
      { geminiApiVersion: 'v1beta' } as GatewayConfig,
      { timeoutMs: 5000 }
    );

    expect(result.endpoint).toContain('/v1beta/models?key=***');
    expect(JSON.stringify(result)).not.toMatch(/secret-key|pass-word/);
  });

  it('a provider health check with an address that cannot be read fails that one check', async () => {
    const result = await checkProviderHealth(
      { name: 'stub', type: 'gemini', baseurl: 'http://[bad', apikey: 'secret-key' } as unknown as ProviderConfig,
      { geminiApiVersion: 'v1beta' } as GatewayConfig,
      { timeoutMs: 5000 }
    );

    expect(result).toMatchObject({ ok: false, error: 'The base URL cannot be read.' });
  });

  it.each([
    ['http://user:pass-word@127.0.0.1/v1?api-key=AZ&KEY=UP&model=m', 'http://***@127.0.0.1/v1?api-key=***&KEY=***&model=m'],
    ['http://key-as-user@127.0.0.1/v1', 'http://***@127.0.0.1/v1'],
    ['http://:pass-word@127.0.0.1/v1', 'http://***@127.0.0.1/v1'],
    ['http://127.0.0.1/v1?x-api-key=A&access-token=B&api_token=C&sig=D&signature=E&secret=F&password=G&client_secret=H', 'http://127.0.0.1/v1?x-api-key=***&access-token=***&api_token=***&sig=***&signature=***&secret=***&password=***&client_secret=***'],
    ['http://127.0.0.1:99999/v1?key=BADPORT', 'an address that cannot be read']
  ])('writes the address %s without its password or keys', (address, written) => {
    expect(sanitizeUrlForLog(address)).toBe(written);
  });
});
