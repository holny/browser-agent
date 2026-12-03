import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSubagentSession } from '../subagent-session-client';
import { validateSubagentSession } from '../subagent-session-state';
import type { AgentConfig } from '@src/store/settings';
import type { SubagentSessionRecord } from '@src/store/types';

const agent: AgentConfig = {
  id: 'agent',
  kind: 'opencode-v2',
  name: 'Agent',
  url: 'http://localhost:2222/prefix',
  directory: '/项目/a b',
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('getSubagentSession', () => {
  it.each([undefined, 'fixture-password'])('uses V1 redirect policy with password %s', async password => {
    const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
      expect(init.redirect).toBe('error');
      return Response.json(url.pathname.endsWith('/status') ? {} : { id: 'ses_1', directory: '/work' });
    });
    vi.stubGlobal('fetch', fetcher);
    await getSubagentSession({ agent: { ...agent, kind: 'opencode-v1' }, password, sessionId: 'ses_1' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('authenticates both V1 resume lookup and activity without URL credentials', async () => {
    const authorization = `Basic ${Buffer.from('用户: 密码🔐 ', 'utf8').toString('base64')}`;
    const fetch = vi.fn(async (url: URL, init: RequestInit) => {
      expect(url.username).toBe('');
      expect(url.password).toBe('');
      expect(new Headers(init.headers).get('authorization')).toBe(authorization);
      return Response.json(url.pathname.endsWith('/status') ? {} : { id: 'ses_1', directory: '/work' });
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      getSubagentSession({
        agent: { ...agent, kind: 'opencode-v1', username: '用户' },
        password: ' 密码🔐 ',
        sessionId: 'ses_1',
      }),
    ).resolves.toMatchObject({ sessionId: 'ses_1', busy: false });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('bounds both HTTP requests with one timeout and reports timeout as a typed error', async () => {
    const timeoutController = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutController.signal);
    let statusStarted!: () => void;
    const started = new Promise<void>(resolve => {
      statusStarted = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ data: { id: 'ses_1', location: { directory: '/work' } } }))
        .mockImplementationOnce(
          (_url: URL, init: RequestInit) =>
            new Promise((_resolve, reject) => {
              init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
              statusStarted();
            }),
        ),
    );
    const pending = getSubagentSession({ agent, sessionId: 'ses_1' });
    await started;
    timeoutController.abort(new DOMException('Timeout', 'TimeoutError'));
    await expect(pending).rejects.toMatchObject({ name: 'SubagentSessionError', code: 'http' });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
  });

  it.each([
    ['opencode-v2', { data: { ses_1: { type: 'running' } } }, true],
    ['opencode-v2', { data: { other: { type: 'running' } } }, false],
    ['opencode-v1', { ses_1: { type: 'busy' } }, true],
    ['opencode-v1', { ses_1: { type: 'retry', attempt: 1, message: 'Retry', next: 1 } }, true],
    ['opencode-v1', { ses_1: { type: 'idle' } }, false],
    ['opencode-v1', { other: { type: 'busy' } }, false],
  ] as const)('proves %s remote activity from %j', async (kind, status, busy) => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json(
            kind === 'opencode-v2'
              ? { data: { id: 'ses_1', location: { directory: '/work' } } }
              : { id: 'ses_1', directory: '/work' },
          ),
        )
        .mockResolvedValueOnce(Response.json(status)),
    );
    expect((await getSubagentSession({ agent: { ...agent, kind }, sessionId: 'ses_1' })).busy).toBe(busy);
  });

  it.each(['opencode-v1', 'opencode-v2'] as const)('fails closed on %s status failures', async kind => {
    const invalid =
      kind === 'opencode-v2'
        ? [
            null,
            [],
            {},
            { data: [] },
            { data: { ses_1: {} } },
            { data: { ses_1: { type: 'unknown' } } },
            { data: { other: null } },
          ]
        : [null, [], { ses_1: {} }, { ses_1: { type: 'unknown' } }, { other: null }, { data: {} }];
    for (const response of [
      new Response(null, { status: 404 }),
      new Response(null, { status: 500 }),
      new Response('{'),
      ...invalid.map(body => Response.json(body)),
    ]) {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(
            Response.json(
              kind === 'opencode-v2'
                ? { data: { id: 'ses_1', location: { directory: '/work' } } }
                : { id: 'ses_1', directory: '/work' },
            ),
          )
          .mockResolvedValueOnce(response),
      );
      await expect(getSubagentSession({ agent: { ...agent, kind }, sessionId: 'ses_1' })).rejects.toMatchObject({
        name: 'SubagentSessionError',
      });
    }
  });

  it('reports activity transport failures without leaking upstream messages', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ data: { id: 'ses_1', location: { directory: '/work' } } }))
        .mockRejectedValueOnce(new Error('sensitive upstream detail')),
    );
    await expect(getSubagentSession({ agent, sessionId: 'ses_1' })).rejects.toMatchObject({
      name: 'SubagentSessionError',
      code: 'http',
      message: 'Subagent session activity request failed',
    });
  });

  it('cancels activity lookup with the same total request budget', async () => {
    const controller = new AbortController();
    let statusSignal: AbortSignal | undefined;
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: { id: 'ses_1', location: { directory: '/work' } } }))
      .mockImplementationOnce((_url: URL, init: RequestInit) => {
        statusSignal = init.signal as AbortSignal;
        return new Promise((_resolve, reject) =>
          statusSignal!.addEventListener('abort', () => reject(statusSignal!.reason), { once: true }),
        );
      });
    vi.stubGlobal('fetch', fetcher);
    const pending = getSubagentSession({ agent, sessionId: 'ses_1', signal: controller.signal });
    await vi.waitFor(() => expect(statusSignal).toBeDefined());
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(statusSignal!.aborted).toBe(true);
  });

  it('reads V2 on the current port with auth and an encoded directory header and proves reattachment', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ data: { id: 'ses_1', location: { directory: agent.directory }, projectID: 'p' } }),
      )
      .mockResolvedValueOnce(Response.json({ data: {} }));
    vi.stubGlobal('fetch', fetcher);
    const remote = await getSubagentSession({ agent, password: 'secret', sessionId: 'ses_1' });
    expect(remote).toEqual({ sessionId: 'ses_1', directory: agent.directory, projectId: 'p', busy: false });
    const [url, init] = fetcher.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe('http://localhost:2222/prefix/api/session/ses_1');
    expect(new Headers(init.headers).get('authorization')).toBe(`Basic ${btoa('opencode:secret')}`);
    expect(new Headers(init.headers).get('x-opencode-directory')).toBe(encodeURIComponent(agent.directory!));
    const record: SubagentSessionRecord = {
      ...remote,
      agentId: agent.id,
      kind: agent.kind,
      description: '',
      createdAt: 0,
      lastUsedAt: 0,
      status: 'unknown',
      url: 'http://localhost:1111',
    };
    expect(() => validateSubagentSession(record, remote, agent.directory!)).not.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [statusUrl, statusInit] = fetcher.mock.calls[1] as unknown as [URL, RequestInit];
    expect(String(statusUrl)).toBe('http://localhost:2222/prefix/api/session/active');
    expect(new Headers(statusInit.headers).get('authorization')).toBe(new Headers(init.headers).get('authorization'));
    expect(new Headers(statusInit.headers).get('x-opencode-directory')).toBe(encodeURIComponent(agent.directory!));
    expect(statusInit.signal).toBe(init.signal);
    expect(statusInit.redirect).toBe('error');
  });

  it('reads the unwrapped V1 session using the directory query and no V2 headers', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: 'ses_1', directory: '/work', projectID: 'p' }))
      .mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal('fetch', fetcher);
    expect(
      await getSubagentSession({ agent: { ...agent, kind: 'opencode-v1', directory: '/work' }, sessionId: 'ses_1' }),
    ).toEqual({ sessionId: 'ses_1', directory: '/work', projectId: 'p', busy: false });
    const [url, init] = fetcher.mock.calls[0] as unknown as [URL, RequestInit];
    expect(new URL(url).pathname).toBe('/prefix/session/ses_1');
    expect(new URL(url).searchParams.get('directory')).toBe('/work');
    expect(new Headers(init.headers).has('x-opencode-directory')).toBe(false);
    const [statusUrl, statusInit] = fetcher.mock.calls[1] as unknown as [URL, RequestInit];
    expect(new URL(statusUrl).pathname).toBe('/prefix/session/status');
    expect(new URL(statusUrl).searchParams.get('directory')).toBe('/work');
    expect(new Headers(statusInit.headers).has('x-opencode-directory')).toBe(false);
    expect(statusInit.signal).toBe(init.signal);
  });

  it.each([
    { data: {} },
    { data: { id: 'other', location: { directory: '/work' } } },
    { data: { id: 'ses_1', location: { directory: 'relative' } } },
    { data: { id: 'ses_1', location: { directory: '/work' }, projectID: 1 } },
  ])('rejects unproven remote identity %j', async body => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(body)),
    );
    await expect(getSubagentSession({ agent, sessionId: 'ses_1' })).rejects.toThrow();
  });

  it.each(['', '../escape', 'x/y', 'bad\u0000id'])(
    'rejects unsafe session ids before fetching: %j',
    async sessionId => {
      const fetcher = vi.fn();
      vi.stubGlobal('fetch', fetcher);
      await expect(getSubagentSession({ agent, sessionId })).rejects.toThrow(/session/i);
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it('rejects missing configured directories before fetching', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(getSubagentSession({ agent: { ...agent, directory: undefined }, sessionId: 'ses_1' })).rejects.toThrow(
      /directory/i,
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('propagates HTTP failures and does not create or restart a session', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetcher);
    await expect(getSubagentSession({ agent, sessionId: 'ses_1' })).rejects.toMatchObject({ code: 'unknown-session' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('preserves cancellation and supplies a bounded request signal', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(getSubagentSession({ agent, sessionId: 'ses_1', signal: controller.signal })).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('propagates in-flight cancellation to the HTTP request', async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: URL, init: RequestInit) => {
        requestSignal = init.signal as AbortSignal;
        return new Promise<Response>((_resolve, reject) => {
          requestSignal!.addEventListener('abort', () => reject(requestSignal!.reason), { once: true });
        });
      }),
    );
    const pending = getSubagentSession({ agent, sessionId: 'ses_1', signal: controller.signal });
    expect(requestSignal).toBeInstanceOf(AbortSignal);
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(requestSignal?.aborted).toBe(true);
  });

  it('bounds requests without a caller signal and refuses credential-bearing redirects', async () => {
    const fetcher = vi.fn(async (_url: URL, init: RequestInit) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.redirect).toBe('error');
      return Response.json(
        String(_url).endsWith('/active') ? { data: {} } : { data: { id: 'ses_1', location: { directory: '/work' } } },
      );
    });
    vi.stubGlobal('fetch', fetcher);
    await getSubagentSession({ agent, sessionId: 'ses_1' });
  });

  it.each([401, 500])('reports HTTP %s without assuming remote termination', async status => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status })),
    );
    await expect(getSubagentSession({ agent, sessionId: 'ses_1' })).rejects.toMatchObject({
      code: 'http',
      message: `Subagent session lookup answered HTTP ${status}`,
    });
  });

  it('rejects malformed JSON without substituting configured identity', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{')),
    );
    await expect(getSubagentSession({ agent, sessionId: 'ses_1' })).rejects.toMatchObject({ code: 'invalid-response' });
  });
});
