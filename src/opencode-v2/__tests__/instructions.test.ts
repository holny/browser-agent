import { describe, expect, it } from 'vitest';
import { putSessionInstructions, TransportError, basicAuthorization } from '../index';

const BASE = 'http://localhost:4096/prefix';

function options(fetchImpl: typeof fetch) {
  return { baseUrl: BASE, sessionId: 'ses/1', key: 'browser/key ?', value: '中文\nInstructions', fetchImpl };
}

describe('putSessionInstructions', () => {
  it('puts the exact entry payload, encoded path and directory header and accepts 204', async () => {
    const log: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (url, init) => {
      log.push({ url: String(url), init });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await expect(
      putSessionInstructions({ ...options(fetchImpl), directory: '/项目/a b', password: 'secret' }),
    ).resolves.toBeUndefined();
    expect(log).toHaveLength(1);
    expect(log[0].url).toBe(`${BASE}/api/experimental/session/ses%2F1/instructions/entries/browser%2Fkey%20%3F`);
    expect(log[0].init?.method).toBe('PUT');
    expect(JSON.parse(String(log[0].init?.body))).toEqual({ value: '中文\nInstructions' });
    const headers = new Headers(log[0].init?.headers);
    expect(headers.get('x-opencode-directory')).toBe(encodeURIComponent('/项目/a b'));
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('authorization')).toBe(basicAuthorization('secret'));
  });

  it('omits the optional directory header and preserves an empty value', async () => {
    const fetchImpl = (async (_url, init) => {
      expect(new Headers(init?.headers).has('x-opencode-directory')).toBe(false);
      expect(JSON.parse(String(init?.body))).toEqual({ value: '' });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await putSessionInstructions({ ...options(fetchImpl), value: '' });
  });

  it.each([200, 201, 202, 400, 401, 404, 500])('rejects status %i with TransportError', async status => {
    const fetchImpl = (async () => new Response(null, { status })) as typeof fetch;
    const error = await putSessionInstructions(options(fetchImpl)).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(TransportError);
    expect(error).toMatchObject({ failure: status < 300 ? 'invalid-response' : 'http', status });
  });

  it('wraps network failures in TransportError', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('connection lost');
    }) as typeof fetch;
    await expect(putSessionInstructions(options(fetchImpl))).rejects.toMatchObject({ failure: 'network' });
  });

  it('rejects a non-local URL with TransportError before fetching', async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const error = await putSessionInstructions({ ...options(fetchImpl), baseUrl: 'https://example.com' }).catch(
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(TransportError);
    expect(error).toMatchObject({ failure: 'invalid-url' });
    expect(called).toBe(false);
  });

  it('propagates caller cancellation to the fetch signal', async () => {
    const controller = new AbortController();
    let received: AbortSignal | null | undefined;
    const fetchImpl = (async (_url, init) => {
      received = init?.signal;
      controller.abort();
      expect(received?.aborted).toBe(true);
      received?.throwIfAborted();
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await expect(putSessionInstructions({ ...options(fetchImpl), signal: controller.signal })).rejects.toBeInstanceOf(
      TransportError,
    );
    expect(received?.aborted).toBe(true);
  });

  it('passes an already aborted signal to fetch', async () => {
    const signal = AbortSignal.abort();
    const fetchImpl = (async (_url, init) => {
      expect(init?.signal?.aborted).toBe(true);
      init?.signal?.throwIfAborted();
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await expect(putSessionInstructions({ ...options(fetchImpl), signal })).rejects.toBeInstanceOf(TransportError);
  });

  it('keeps the service timeout when a caller signal is supplied', async () => {
    const fetchImpl = (async (_url, init) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 100);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(init.signal?.reason);
        });
      });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await expect(
      putSessionInstructions({ ...options(fetchImpl), signal: new AbortController().signal, timeoutMs: 5 }),
    ).rejects.toMatchObject({ failure: 'timeout' });
  });
});
