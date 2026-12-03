import { afterEach, describe, expect, it, vi } from 'vitest';
import { switchSessionAgent } from '../session-state';

afterEach(() => vi.unstubAllGlobals());

describe('session agent switch', () => {
  it('posts the agent to the real session agent route', async () => {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    await switchSessionAgent({ baseUrl: 'http://localhost:4096', sessionId: 'ses_1', agent: 'plan' });
    const [url, init] = fetch.mock.calls[0];
    expect(url.pathname).toBe('/api/session/ses_1/agent');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ agent: 'plan' });
  });
});
