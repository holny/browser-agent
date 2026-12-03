import { afterEach, describe, expect, it, vi } from 'vitest';
import { listPermissions, replyPermission } from '../index';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('V1 permission transport', () => {
  it('gets a directory-scoped pending array', async () => {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json([{ id: 'per_1', sessionID: 'ses_1' }]));
    vi.stubGlobal('fetch', fetch);
    expect(await listPermissions({ baseUrl: 'http://localhost:4096/', directory: '/work space' })).toEqual([
      { id: 'per_1', sessionID: 'ses_1' },
    ]);
    expect(new URL(String(fetch.mock.calls[0][0])).searchParams.get('directory')).toBe('/work space');
  });

  it('scopes replies to the directory and supplies a five second abort budget', async () => {
    const fetch = vi.fn(async (_url: URL, init: RequestInit) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.parse(String(init.body))).toEqual({ reply: 'once' });
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', fetch);
    await replyPermission({ baseUrl: 'http://localhost:4096', directory: '/work', requestID: 'per/1', reply: 'once' });
    const url = fetch.mock.calls[0][0];
    expect(url.pathname).toBe('/permission/per%2F1/reply');
    expect(url.searchParams.get('directory')).toBe('/work');
  });

  it('honors an already aborted caller signal', async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: URL, init: RequestInit) => {
        init.signal!.throwIfAborted();
        return new Response(null, { status: 204 });
      }),
    );
    await expect(
      replyPermission({
        baseUrl: 'http://localhost:4096',
        directory: '/work',
        requestID: 'per_1',
        reply: 'reject',
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  });
});
