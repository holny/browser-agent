// task 执行器的单测：探活 failover、模板四段、权限应答、超时断点。引擎客户端用 vi.mock 打桩。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as V1Client from '@src/opencode-v1';
import type * as V2Client from '@src/opencode-v2';

const v2 = vi.hoisted(() => ({
  createSession: vi.fn(async (_o: { baseUrl: string; directory?: string; agent?: string; title?: string }) => 'sid-v2'),
  promptSession: vi.fn(async (_o: { baseUrl: string; sessionId: string; text: string }) => undefined),
  interruptSession: vi.fn(async (_o: { baseUrl: string; sessionId: string }) => undefined),
  probeService: vi.fn(async (_o: { baseUrl: string; directory?: string; signal?: AbortSignal }) => ({
    version: 'test',
    directory: '/tmp/x',
  })),
  replySessionPermission: vi.fn(async () => undefined),
  listSessionPermissions: vi.fn(async () => []),
  PermissionRequestSchema: { safeParse: (data: unknown) => ({ success: true, data }) },
  subscribeEvents: vi.fn((o: { onEvent: (e: Record<string, unknown>) => void; signal?: AbortSignal }) => {
    captured.onEvent = o.onEvent;
    o.signal?.addEventListener('abort', () => o.onEvent({ type: 'stream.ended' }));
    queueMicrotask(() => o.onEvent({ type: 'server.connected' }));
    return { close: () => undefined };
  }),
  fsWrite: vi.fn(async () => undefined),
  putSessionInstructions: vi.fn(async (_options: { sessionId: string; key: string; value: string }) => undefined),
  listAgents: vi.fn(async () => [{ name: 'build', mode: 'primary' }]),
  switchModel: vi.fn(async (_o: { sessionId: string; providerID: string; modelID: string }) => undefined),
  listModels: vi.fn(async () => [
    {
      providerID: 'safe-provider',
      modelID: 'safe-model',
      name: 'Safe Model',
      apiKey: 'secret-key',
      baseURL: 'https://secret.invalid',
    },
  ]),
}));
const v1 = vi.hoisted(() => ({
  createSession: vi.fn(async () => ({ id: 'sid-v1' })),
  promptAsync: vi.fn(async (_options: { text: string; system?: string; agent?: string }) => {
    captured.onV1Event?.({ type: 'session.idle', properties: { sessionID: 'sid-v1' } });
  }),
  abortSession: vi.fn(async () => undefined),
  probeV1Service: vi.fn(async (_o: { baseUrl: string; directory?: string; signal?: AbortSignal }) => ({
    version: 'test',
  })),
  replyPermission: vi.fn(async () => undefined),
  listAgents: vi.fn(async () => [{ name: 'build', mode: 'primary' }]),
  listProviders: vi.fn(async () => [
    {
      id: 'safe-provider',
      name: 'Safe Provider',
      models: [{ id: 'safe-model', name: 'Safe Model' }],
      apiKey: 'secret-key',
    },
  ]),
  patchConfig: vi.fn(async () => undefined),
  readSessionIdle: vi.fn((properties: Record<string, unknown>) => ({ sessionID: properties.sessionID })),
  subscribeEvents: vi.fn(async (o: { onEvent: (e: Record<string, unknown>) => void }) => {
    captured.onV1Event = o.onEvent;
    return { close: () => undefined };
  }),
}));

const captured: { onEvent?: (e: Record<string, unknown>) => void; onV1Event?: (e: Record<string, unknown>) => void } =
  {};

vi.mock('@src/opencode-v2', async importOriginal => ({
  ...(await importOriginal<typeof V2Client>()),
  ...v2,
}));
vi.mock('@src/opencode-v1', async importOriginal => ({
  ...(await importOriginal<typeof V1Client>()),
  ...v1,
}));

import { resetProbeCache, runSubagent, SUBAGENT_TOOL, type SubagentDeps } from '@src/extension/subagent';
import type { AgentConfig } from '@src/store/settings';

const v2Agent: AgentConfig = {
  id: 'a-v2',
  kind: 'opencode-v2',
  name: 'OpenCode V2',
  url: 'http://127.0.0.1:4096',
  directory: '/tmp/proj',
};
const v1Agent: AgentConfig = {
  id: 'a-v1',
  kind: 'opencode-v1',
  name: 'OpenCode V1',
  url: 'http://127.0.0.1:64748',
  directory: '/tmp/proj',
};

function deps(over: Partial<SubagentDeps> = {}): SubagentDeps {
  return {
    conversationId: 'c1',
    chain: [v2Agent],
    timeoutSec: 300,
    autoAllow: false,
    ask: vi.fn(
      async (_req: { label: string; action: string; resources: string[] }, _signal: AbortSignal) => 'approve' as const,
    ),
    report: vi.fn(),
    pageContext: vi.fn(async () => ({
      status: 'available' as const,
      tabId: 7,
      revision: 8,
      text: 'snapshot · rev 8\n<<<page-content ab12 site=github.com>>>\n[a1] textbox "Quantity" value="2"\n[a2] password [redacted]\n<<<end-page-content ab12>>>',
    })),
    readSessions: vi.fn(async () => []),
    writeSession: vi.fn(async () => undefined),
    signal: new AbortController().signal,
    ...over,
  };
}
const args = { description: '价格分析', prompt: '把页面价格写进 notes.md' };

it('rejects an unknown session ID before dispatching an external prompt', async () => {
  const result = await runSubagent({ ...args, sessionID: 'ses_unknown' }, deps());
  expect(result.isError).toBe(true);
  expect(result.text).toMatch(/unknown|未知|找不到/i);
  expect(v1.promptAsync).not.toHaveBeenCalled();
  expect(v2.promptSession).not.toHaveBeenCalled();
});

beforeEach(() => {
  vi.clearAllMocks();
  captured.onEvent = undefined;
  captured.onV1Event = undefined;
  resetProbeCache();
  (globalThis as { chrome?: unknown }).chrome = {
    scripting: {
      executeScript: async () => [
        { result: { title: 'Sign in to GitHub', url: 'https://github.com/login', text: '价格 $49.90 登录表单' } },
      ],
    },
  } as never;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('runSubagent', () => {
  it.each([v1Agent, v2Agent])('uses the matching configured model on a fresh $kind run', async agent => {
    const pending = runSubagent(
      args,
      deps({
        chain: [agent],
        defaultModel: { agentId: agent.id, providerID: 'configured-provider', modelID: 'configured-model' },
      }),
    );
    if (agent.kind === 'opencode-v2') {
      await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
      captured.onEvent?.({ type: 'session.execution.succeeded', sessionID: 'sid-v2' });
    }
    expect((await pending).isError).toBe(false);
    const request = agent.kind === 'opencode-v2' ? v2.createSession : v1.promptAsync;
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining(
        agent.kind === 'opencode-v2'
          ? { providerID: 'configured-provider', modelID: 'configured-model' }
          : { model: { providerID: 'configured-provider', modelID: 'configured-model' } },
      ),
    );
  });

  it.each([v1Agent, v2Agent])('preserves explicit model precedence on $kind', async agent => {
    const pending = runSubagent(
      { ...args, providerID: 'explicit', modelID: 'override' },
      deps({
        chain: [agent],
        defaultModel: { agentId: agent.id, providerID: 'configured', modelID: 'default' },
      }),
    );
    if (agent.kind === 'opencode-v2') {
      await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
      captured.onEvent?.({ type: 'session.execution.succeeded', sessionID: 'sid-v2' });
    }
    expect((await pending).isError).toBe(false);
    expect(agent.kind === 'opencode-v2' ? v2.createSession : v1.promptAsync).toHaveBeenCalledWith(
      expect.objectContaining(
        agent.kind === 'opencode-v2'
          ? { providerID: 'explicit', modelID: 'override' }
          : { model: { providerID: 'explicit', modelID: 'override' } },
      ),
    );
  });

  it('does not pass the preferred engine model to a failover engine', async () => {
    v2.probeService.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const result = await runSubagent(
      args,
      deps({
        chain: [v2Agent, v1Agent],
        defaultModel: { agentId: v2Agent.id, providerID: 'configured', modelID: 'default' },
      }),
    );
    expect(result.isError).toBe(false);
    expect(v1.promptAsync.mock.calls[0][0]).not.toHaveProperty('model');
  });

  it.each(
    [v1Agent, v2Agent].flatMap(agent =>
      ['configured', 'explicit', 'different-agent'].map(selection => ({ agent, selection })),
    ),
  )('selects $selection model for a normal resumed $agent.kind session', async ({ agent, selection }) => {
    const sid = agent.kind === 'opencode-v2' ? 'sid-v2' : 'sid-v1';
    const lookupSession = vi.fn(async () => ({ sessionId: sid, directory: '/tmp/proj', busy: false }));
    const pending = runSubagent(
      {
        ...args,
        sessionID: sid,
        ...(selection === 'explicit' ? { providerID: 'explicit', modelID: 'override' } : {}),
      },
      deps({
        chain: [agent],
        defaultModel: {
          agentId: selection === 'different-agent' ? 'other-agent' : agent.id,
          providerID: 'configured',
          modelID: 'default',
        },
        readSessions: async () => [
          {
            sessionId: sid,
            agentId: agent.id,
            kind: agent.kind,
            directory: '/tmp/proj',
            description: '',
            createdAt: 1,
            lastUsedAt: 1,
            status: 'idle',
          },
        ],
        lookupSession,
      }),
    );
    if (agent.kind === 'opencode-v2') {
      await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
      captured.onEvent?.({ type: 'session.execution.succeeded', sessionID: sid });
    }
    expect((await pending).isError).toBe(false);
    expect(v1.createSession).not.toHaveBeenCalled();
    expect(v2.createSession).not.toHaveBeenCalled();
    const prompt = agent.kind === 'opencode-v2' ? v2.promptSession : v1.promptAsync;
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(lookupSession.mock.invocationCallOrder[0]).toBeLessThan(prompt.mock.invocationCallOrder[0]);
    if (selection === 'different-agent') {
      expect(v2.switchModel).not.toHaveBeenCalled();
      if (agent.kind === 'opencode-v1') expect(v1.promptAsync.mock.calls[0][0]).not.toHaveProperty('model');
    } else {
      const model =
        selection === 'explicit'
          ? { providerID: 'explicit', modelID: 'override' }
          : { providerID: 'configured', modelID: 'default' };
      if (agent.kind === 'opencode-v1') expect(v1.promptAsync).toHaveBeenCalledWith(expect.objectContaining({ model }));
      else {
        expect(v2.switchModel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: sid, ...model }));
        expect(lookupSession.mock.invocationCallOrder[0]).toBeLessThan(v2.switchModel.mock.invocationCallOrder[0]);
        expect(v2.switchModel.mock.invocationCallOrder[0]).toBeLessThan(prompt.mock.invocationCallOrder[0]);
      }
    }
  });

  it.each(
    [v1Agent, v2Agent].flatMap(agent =>
      (['idle', 'failed', 'unknown', 'interrupted'] as const).flatMap(status =>
        [
          { recoveryChecked: false, providerID: 'alternative', modelID: 'healthy' },
          { recoveryChecked: true },
          { recoveryChecked: true, providerID: 'failed', modelID: 'broken' },
        ].map(selection => ({ agent, status, selection })),
      ),
    ),
  )(
    'does not let configured defaults bypass $agent.kind $status recovery: $selection',
    async ({ agent, status, selection }) => {
      const sid = agent.kind === 'opencode-v2' ? 'sid-v2' : 'sid-v1';
      const result = await runSubagent(
        { ...args, sessionID: sid, ...selection },
        deps({
          chain: [agent],
          defaultModel: { agentId: agent.id, providerID: 'configured', modelID: 'default' },
          readSessions: async () => [
            {
              sessionId: sid,
              agentId: agent.id,
              kind: agent.kind,
              directory: '/tmp/proj',
              description: '',
              createdAt: 1,
              lastUsedAt: 1,
              status,
              recovery: { providerID: 'failed', modelID: 'broken' },
            },
          ],
          lookupSession: async () => ({ sessionId: sid, directory: '/tmp/proj', busy: false }),
        }),
      );
      expect(result.isError).toBe(true);
      expect(result.text).toContain('Recovery blocked');
      expect(v2.switchModel).not.toHaveBeenCalled();
      expect(v2.promptSession).not.toHaveBeenCalled();
      expect(v1.promptAsync).not.toHaveBeenCalled();
    },
  );

  it.each(
    [v1Agent, v2Agent].flatMap(agent =>
      [
        { directory: '/tmp/proj', busy: true },
        { directory: '/tmp/proj', busy: undefined },
        { directory: '/tmp/other', busy: false },
      ].map(remote => ({ agent, remote })),
    ),
  )('validates $agent.kind before applying a configured resume model: $remote', async ({ agent, remote }) => {
    const sid = agent.kind === 'opencode-v2' ? 'sid-v2' : 'sid-v1';
    const result = await runSubagent(
      { ...args, sessionID: sid },
      deps({
        chain: [agent],
        defaultModel: { agentId: agent.id, providerID: 'configured', modelID: 'default' },
        readSessions: async () => [
          {
            sessionId: sid,
            agentId: agent.id,
            kind: agent.kind,
            directory: '/tmp/proj',
            description: '',
            createdAt: 1,
            lastUsedAt: 1,
            status: 'idle',
          },
        ],
        lookupSession: async () => ({ sessionId: sid, ...remote }),
      }),
    );
    expect(result.isError).toBe(true);
    expect(v2.switchModel).not.toHaveBeenCalled();
    expect(v2.promptSession).not.toHaveBeenCalled();
    expect(v1.promptAsync).not.toHaveBeenCalled();
  });

  it.each([true, undefined])('blocks recovery when remote idle is not proven (%s)', async busy => {
    const lookupSession = vi.fn(async () => ({ sessionId: 'sid-old', directory: '/tmp/proj', busy }));
    const result = await runSubagent(
      { ...args, sessionID: 'sid-old', providerID: 'alternative', modelID: 'healthy', recoveryChecked: true },
      deps({
        readSessions: async () => [
          {
            sessionId: 'sid-old',
            agentId: 'a-v2',
            kind: 'opencode-v2',
            directory: '/tmp/proj',
            description: '',
            createdAt: 1,
            lastUsedAt: 1,
            status: 'unknown',
            recovery: { providerID: 'failed', modelID: 'broken' },
          },
        ],
        lookupSession,
      }),
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain(busy ? 'session busy' : 'session invalid-response');
    expect(lookupSession).toHaveBeenCalledTimes(1);
    expect(v2.switchModel).not.toHaveBeenCalled();
    expect(v2.promptSession).not.toHaveBeenCalled();
  });

  it('blocks an interrupted session with unknown effects even without a known failed model', async () => {
    const result = await runSubagent(
      { ...args, sessionID: 'sid-old' },
      deps({
        readSessions: async () => [
          {
            sessionId: 'sid-old',
            agentId: 'a-v2',
            kind: 'opencode-v2',
            directory: '/tmp/proj',
            description: '',
            createdAt: 1,
            lastUsedAt: 1,
            status: 'interrupted',
          },
        ],
        lookupSession: async () => ({ sessionId: 'sid-old', directory: '/tmp/proj', busy: false }),
      }),
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain('side effects must be checked');
    expect(v2.promptSession).not.toHaveBeenCalled();
  });
  it.each([
    { recoveryChecked: false, providerID: 'alternative', modelID: 'healthy' },
    { recoveryChecked: true },
    { recoveryChecked: true, providerID: 'failed', modelID: 'broken' },
  ])('blocks unsafe or unchanged failed-session recovery %j', async selection => {
    const result = await runSubagent(
      { ...args, sessionID: 'sid-old', ...selection },
      deps({
        readSessions: async () => [
          {
            sessionId: 'sid-old',
            agentId: 'a-v2',
            kind: 'opencode-v2',
            directory: '/tmp/proj',
            description: '',
            createdAt: 1,
            lastUsedAt: 1,
            status: 'unknown',
            recovery: { providerID: 'failed', modelID: 'broken' },
          },
        ],
        lookupSession: async () => ({ sessionId: 'sid-old', directory: '/tmp/proj', busy: false }),
      }),
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Recovery blocked');
    expect(v2.switchModel).not.toHaveBeenCalled();
    expect(v2.promptSession).not.toHaveBeenCalled();
  });

  it.each(['opencode-v1', 'opencode-v2'] as const)(
    'allows only explicit checked alternative recovery in %s',
    async kind => {
      const agent = kind === 'opencode-v1' ? v1Agent : v2Agent;
      const sid = kind === 'opencode-v1' ? 'sid-v1' : 'sid-v2';
      const lookupSession = vi.fn(async () => ({ sessionId: sid, directory: '/tmp/proj', busy: false }));
      const d = deps({
        chain: [agent],
        defaultModel: { agentId: agent.id, providerID: 'configured', modelID: 'default' },
        lookupSession,
        readSessions: async () => [
          {
            sessionId: sid,
            agentId: agent.id,
            kind,
            directory: '/tmp/proj',
            description: '',
            createdAt: 1,
            lastUsedAt: 1,
            status: 'unknown',
            recovery: { providerID: 'failed', modelID: 'broken' },
          },
        ],
      });
      const pending = runSubagent(
        { ...args, sessionID: sid, providerID: 'alternative', modelID: 'healthy', recoveryChecked: true },
        d,
      );
      if (kind === 'opencode-v2') {
        await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
        captured.onEvent?.({ type: 'session.execution.succeeded', sessionID: sid });
      }
      expect((await pending).isError).toBe(false);
      expect(lookupSession).toHaveBeenCalledTimes(1);
      if (kind === 'opencode-v1')
        expect(v1.promptAsync).toHaveBeenCalledWith(
          expect.objectContaining({ model: { providerID: 'alternative', modelID: 'healthy' } }),
        );
      else
        expect(v2.switchModel).toHaveBeenCalledWith(
          expect.objectContaining({ providerID: 'alternative', modelID: 'healthy' }),
        );
      expect(d.writeSession).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'idle', recovery: undefined }));
    },
  );
  it('allows checked V1 recovery using another model on the same provider', async () => {
    const result = await runSubagent(
      { ...args, sessionID: 'sid-v1', providerID: 'fixture-provider', modelID: 'model-b', recoveryChecked: true },
      deps({
        chain: [v1Agent],
        lookupSession: async () => ({ sessionId: 'sid-v1', directory: '/tmp/proj', busy: false }),
        readSessions: async () => [
          {
            sessionId: 'sid-v1',
            agentId: v1Agent.id,
            kind: 'opencode-v1',
            directory: '/tmp/proj',
            description: '',
            createdAt: 1,
            lastUsedAt: 1,
            status: 'unknown',
            recovery: { providerID: 'fixture-provider', modelID: 'model-a' },
          },
        ],
      }),
    );
    expect(result.isError).toBe(false);
    expect(v1.promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({ model: { providerID: 'fixture-provider', modelID: 'model-b' } }),
    );
  });
  it.each(['Unable to connect. Is the computer able to access the url?', 'connect to the url'])(
    'reports the recorded V1 APIError shape with safe signature %s and excludes user text',
    async message => {
      v1.promptAsync.mockImplementationOnce(async () => {
        captured.onV1Event?.({
          type: 'message.updated',
          properties: { sessionID: 'sid-v1', info: { id: 'user', role: 'user' } },
        });
        captured.onV1Event?.({
          type: 'message.part.updated',
          properties: {
            sessionID: 'sid-v1',
            part: { id: 'p-user', messageID: 'user', type: 'text', text: 'PRIVATE-USER-ECHO' },
          },
        });
        captured.onV1Event?.({
          type: 'message.updated',
          properties: {
            sessionID: 'sid-v1',
            info: {
              id: 'assistant',
              role: 'assistant',
              providerID: 'fixture-provider',
              modelID: 'deepv113',
              error: {
                name: 'APIError',
                data: {
                  message,
                  isRetryable: true,
                  metadata: { url: 'https://private.invalid?token=secret' },
                },
              },
            },
          },
        });
      });
      const result = await runSubagent(args, deps({ chain: [v1Agent] }));
      expect(result.isError).toBe(true);
      expect(result.text).toContain('connection failed');
      expect(result.text).toContain('Actual provider: fixture-provider; model: deepv113');
      expect(result.text).toContain('"category":"network"');
      expect(result.text).toContain('explicit different providerID and modelID');
      expect(result.text).not.toMatch(/PRIVATE-USER-ECHO|private.invalid|token=secret/);
      expect(v1.promptAsync).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps nested non-Error prompt rejection detail without replay', async () => {
    v1.promptAsync.mockRejectedValueOnce({
      name: 'APIError',
      data: { cause: { code: 'ConnectionRefused' }, message: 'fetch failed private-data' },
    });
    const result = await runSubagent(args, deps({ chain: [v1Agent] }));
    expect(result.text).toContain('ConnectionRefused');
    expect(result.text).toContain('fetch failed');
    expect(result.text).not.toContain('private-data');
    expect(v1.promptAsync).toHaveBeenCalledTimes(1);
  });

  it('ranks alternative models away from the failed network provider', async () => {
    v2.listModels.mockResolvedValueOnce([
      { providerID: 'failed', modelID: 'broken', name: 'Broken', apiKey: '', baseURL: '' },
      { providerID: 'failed', modelID: 'other', name: 'Other', apiKey: '', baseURL: '' },
      { providerID: 'alternative', modelID: 'healthy', name: 'Healthy', apiKey: '', baseURL: '' },
    ]);
    const pending = runSubagent({ ...args, providerID: 'failed', modelID: 'broken' }, deps());
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    captured.onEvent?.({
      type: 'session.execution.failed',
      sessionID: 'sid-v2',
      error: { cause: { code: 'ECONNREFUSED' } },
    });
    const result = await pending;
    expect(result.text).not.toContain('failed/broken');
    expect(result.text.indexOf('alternative/healthy')).toBeLessThan(result.text.indexOf('failed/other'));
    expect(result.text).toContain('availability unverified');
    expect(result.text).toContain('side effects');
  });
  it('reports a V1 unspecified service default failure with connected same-provider alternatives', async () => {
    v1.listProviders.mockResolvedValueOnce([
      {
        id: 'fixture-provider',
        name: 'Fixture provider',
        models: [
          { id: 'model-a', name: 'A' },
          { id: 'model-b', name: 'B' },
        ],
        apiKey: '',
        connected: true,
      },
      { id: 'unconnected', name: 'Other', models: [{ id: 'other', name: 'Other' }], apiKey: '', connected: false },
    ] as never);
    v1.promptAsync.mockImplementationOnce(async () => {
      captured.onV1Event?.({
        type: 'session.error',
        properties: {
          sessionID: 'sid-v1',
          error: { name: 'UnknownError', data: { message: 'Model not found: fixture-provider/missing.' } },
        },
      });
    });
    const result = await runSubagent(args, deps({ chain: [v1Agent] }));
    expect(v1.promptAsync.mock.calls[0]?.[0]).not.toHaveProperty('model');
    expect(result.text).toContain('Attempted service default (not specified)');
    expect(result.text).toContain('Actual provider: unknown; model: unknown');
    expect(result.text).toContain('fixture-provider/model-a');
    expect(result.text).not.toContain('unconnected/other');
    expect(result.text).toContain('same provider');
    expect(v1.promptAsync).toHaveBeenCalledTimes(1);
  });
  it.each([
    [{ _tag: 'ModelNotFound' }, 'model not found'],
    [{ _tag: 'ModelNotFoundError' }, 'model not found'],
    [{ _tag: 'ProviderModelNotFoundError' }, 'model not found'],
    [{ message: 'Model unavailable' }, 'model not found'],
    [{ name: 'ProviderAuthError', data: { message: 'invalid API key private-value' } }, 'provider authentication'],
    [{ name: 'ModelNotFoundError' }, 'model not found'],
    [{ failure: 'network' }, 'network'],
    [{ failure: 'timeout' }, 'timeout'],
  ])('reports safe categories for %j', async (error, expected) => {
    const pending = runSubagent(args, deps());
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    captured.onEvent?.({ type: 'session.execution.failed', sessionID: 'sid-v2', error });
    const result = await pending;
    expect(result.text).toContain(expected);
    expect(result.text).not.toContain('private-value');
  });
  it.each(['opencode-v1', 'opencode-v2'] as const)(
    'reports only validated structured model fields for typed %s model failures',
    async kind => {
      const error = {
        _tag: 'ModelNotFound',
        data: { providerID: 'missing-provider', modelID: 'org/missing-model' },
        message: 'providerID=raw-provider modelID=raw-model https://private.invalid?key=sk-private-secret',
      };
      let result;
      if (kind === 'opencode-v1') {
        v1.promptAsync.mockImplementationOnce(async () => {
          captured.onV1Event?.({ type: 'session.error', properties: { sessionID: 'sid-v1', error } });
        });
        result = await runSubagent(args, deps({ chain: [v1Agent] }));
        expect(v1.promptAsync).toHaveBeenCalledTimes(1);
        expect(v1.promptAsync.mock.calls[0]?.[0]).not.toHaveProperty('model');
        expect(v1.patchConfig).not.toHaveBeenCalled();
      } else {
        const pending = runSubagent(args, deps());
        await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
        captured.onEvent?.({ type: 'session.execution.failed', sessionID: 'sid-v2', error });
        result = await pending;
        expect(v2.promptSession).toHaveBeenCalledTimes(1);
        expect(v2.switchModel).not.toHaveBeenCalled();
      }
      expect(result.isError).toBe(true);
      expect(result.text).toContain('"category":"model-unavailable"');
      expect(result.text).toContain(
        kind === 'opencode-v1'
          ? 'Attempted service default (not specified)'
          : 'Attempted provider: unknown; model: unknown',
      );
      expect(result.text).toContain('Actual provider: missing-provider; model: org/missing-model');
      expect(result.text).toContain('availability unverified');
      expect(result.text).not.toMatch(/raw-provider|raw-model|private.invalid|sk-private-secret/);
    },
  );
  it.each([
    {},
    { providerID: 'https://private.invalid', modelID: 'safe-model' },
    { providerID: 'safe-provider', modelID: 'sk-private-secret' },
    { providerID: 'service-pass', modelID: 'safe-model' },
    { providerID: 123, modelID: 'safe-model' },
  ])('keeps unvalidated V1 ModelNotFound model data unknown: %j', async data => {
    v1.promptAsync.mockRejectedValueOnce({
      _tag: 'ModelNotFound',
      data,
      message: 'providerID=raw-provider modelID=raw-model',
    });
    const result = await runSubagent(args, deps({ chain: [{ ...v1Agent, password: 'service-pass' }] }));
    expect(result.text).toContain('"category":"model-unavailable"');
    expect(result.text).toContain('Actual provider: unknown; model: unknown');
    expect(result.text).not.toMatch(/raw-provider|raw-model|private.invalid|sk-private-secret|service-pass/);
    expect(v1.promptAsync).toHaveBeenCalledTimes(1);
  });
  it.each([401, 403, 404])('preserves V2 transport status %i without exposing response text', async status => {
    const { TransportError } = await import('@src/opencode-v2');
    v2.createSession.mockRejectedValueOnce(new TransportError('http', 'Bearer hidden-response', status));
    const result = await runSubagent({ ...args, providerID: 'vendor', modelID: 'org/model:latest' }, deps());
    expect(result.text).toContain(`HTTP ${status}`);
    expect(result.text).toContain('Attempted provider: vendor; model: org/model:latest');
    expect(result.text).toContain('Actual provider: unknown; model: unknown');
    expect(result.text).not.toContain('hidden-response');
    expect(result.text).toContain('Registered models, availability unverified');
  });

  it.each(['routing', 'routing'])(
    'reads actual routed IDs from %s and redacts embedded credentials',
    async field => {
      v2.listModels.mockResolvedValueOnce([
        {
          providerID: 'vendor',
          modelID: 'org/model:latest',
          name: 'model-hidden-credential',
          apiKey: 'hidden-credential',
          baseURL: 'http://private.invalid',
        },
        {
          providerID: 'vendor',
          modelID: 'model-sk-abcdefghijklmnop123456',
          name: 'Safe',
          apiKey: 'other-key',
          baseURL: '',
        },
      ]);
      const pending = runSubagent(
        { ...args, providerID: 'attempt', modelID: 'requested' },
        deps({ chain: [{ ...v2Agent, password: 'service-pass' }] }),
      );
      await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
      captured.onEvent?.({
        type: 'session.step.ended',
        sessionID: 'sid-v2',
        [field]: { model: 'vendor/org/model:latest' },
      });
      captured.onEvent?.({
        type: 'session.execution.failed',
        sessionID: 'sid-v2',
        error: { name: 'ContextOverflowError', message: 'context length exceeded hidden-credential' },
      });
      const result = await pending;
      expect(result.text).toContain('Actual provider: vendor; model: org/model:latest');
      expect(result.text).toContain('Attempted provider: attempt; model: requested');
      expect(result.text).toContain('context overflow');
      expect(result.text).not.toMatch(/hidden-credential|abcdefghijklmnop|private.invalid|service-pass/);
    },
  );

  it('returns promptly on Stop during an unresponsive probe', async () => {
    v2.probeService.mockReturnValueOnce(new Promise(() => undefined));
    const controller = new AbortController();
    const pending = runSubagent(args, deps({ signal: controller.signal }));
    controller.abort();
    expect((await pending).isError).toBe(true);
    expect(v2.createSession).not.toHaveBeenCalled();
  });

  it.each(['createSession', 'listAgents'] as const)('bounds and cancels V2 %s setup on Stop', async method => {
    v2[method].mockReturnValueOnce(new Promise<never>(() => undefined));
    const controller = new AbortController();
    const pending = runSubagent(args, deps({ signal: controller.signal }));
    await vi.waitFor(() => expect(v2[method]).toHaveBeenCalled());
    controller.abort();
    expect((await pending).isError).toBe(true);
    expect(v2[method].mock.calls[0]?.[0]).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(v2.promptSession).not.toHaveBeenCalled();
  });

  it('bounds ambiguous prompt admission after Stop and never retries', async () => {
    v2.promptSession.mockReturnValueOnce(new Promise(() => undefined));
    const controller = new AbortController();
    const pending = runSubagent(args, deps({ signal: controller.signal }));
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    controller.abort();
    expect((await pending).isError).toBe(true);
    expect(v2.promptSession).toHaveBeenCalledTimes(1);
    expect(v2.interruptSession).toHaveBeenCalled();
  });

  it('interrupts late admission after its bounded timeout report without retrying', async () => {
    vi.useFakeTimers();
    let admit!: () => void;
    v2.promptSession.mockReturnValueOnce(
      new Promise(resolve => {
        admit = () => resolve(undefined);
      }),
    );
    const pending = runSubagent(args, deps());
    await vi.advanceTimersByTimeAsync(7_000);
    expect((await pending).isError).toBe(true);
    const interrupts = v2.interruptSession.mock.calls.length;
    admit();
    await vi.advanceTimersByTimeAsync(0);
    expect(v2.interruptSession.mock.calls.length).toBeGreaterThan(interrupts);
    expect(v2.promptSession).toHaveBeenCalledTimes(1);
  });

  it('cancels diagnostics on Stop', async () => {
    v2.listModels.mockReturnValueOnce(new Promise(() => undefined));
    const controller = new AbortController();
    const pending = runSubagent(args, deps({ signal: controller.signal }));
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    captured.onEvent?.({
      type: 'session.execution.failed',
      sessionID: 'sid-v2',
      error: { name: 'ModelNotFoundError' },
    });
    await vi.waitFor(() => expect(v2.listModels).toHaveBeenCalled());
    controller.abort();
    expect((await pending).isError).toBe(true);
    expect(v2.promptSession).toHaveBeenCalledTimes(1);
  });

  it('reports safe V1 network diagnostics without leaking error or provider secrets', async () => {
    v1.promptAsync.mockImplementationOnce(async () => {
      captured.onV1Event?.({
        type: 'message.updated',
        properties: {
          sessionID: 'sid-v1',
          info: {
            id: 'a',
            role: 'assistant',
            providerID: 'fixture-provider',
            modelID: 'deepv113',
            error: {
              name: 'APIError',
              data: { message: 'ConnectionRefused https://secret.invalid Bearer secret-key' },
            },
          },
        },
      });
    });
    const result = await runSubagent(args, deps({ chain: [{ ...v1Agent, password: 'secret-key' }] }));
    expect(result.text).toContain('ConnectionRefused');
    expect(result.text).toContain('fixture-provider');
    expect(result.text).toContain('deepv113');
    expect(result.text).toContain('safe-model');
    expect(result.text).not.toContain('secret-key');
    expect(result.text).not.toContain('https://secret.invalid');
    expect(v1.listProviders).toHaveBeenCalledWith(expect.objectContaining({ password: 'secret-key' }));
    expect(v1.promptAsync).toHaveBeenCalledTimes(1);
  });
  it('reports V2 nested status and event model without a second prompt', async () => {
    const pending = runSubagent(args, deps());
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    captured.onEvent?.({
      type: 'session.execution.failed',
      sessionID: 'sid-v2',
      model: { providerID: 'actual', id: 'actual-model' },
      error: { data: { statusCode: 503, cause: { message: 'ConnectionRefused' } } },
    });
    const result = await pending;
    expect(result.text).toContain('HTTP 503');
    expect(result.text).toContain('ConnectionRefused');
    expect(result.text).toContain('actual-model');
    expect(result.text).not.toContain('secret-key');
    expect(v2.promptSession).toHaveBeenCalledTimes(1);
  });
  it('bounds long model diagnostic lists and omits unsafe identifiers', async () => {
    v2.listModels.mockResolvedValueOnce(
      Array.from({ length: 40 }, (_, i) => ({
        providerID: `p${i}`,
        modelID: `m${i}`,
        name: `M${i}`,
        apiKey: 'sk-leak',
        baseURL: 'http://leak.invalid',
      })),
    );
    const pending = runSubagent(args, deps());
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    captured.onEvent?.({ type: 'session.execution.failed', sessionID: 'sid-v2', error: { message: 'boom' } });
    const result = await pending;
    expect(result.text).toContain('p0/m0');
    expect(result.text).toContain('[truncated]');
    expect(result.text).not.toContain('p39');
    expect(result.text).not.toContain('sk-leak');
    expect(result.text).not.toContain('leak.invalid');
  });

  it('rejects an incomplete model pair before contacting the engine', async () => {
    const result = await runSubagent({ ...args, providerID: 'provider' }, deps());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('INVALID_ARGUMENT');
    expect(v2.probeService).not.toHaveBeenCalled();
  });

  it('passes explicit V1 model selection to the prompt', async () => {
    const result = await runSubagent({ ...args, providerID: 'provider', modelID: 'model' }, deps({ chain: [v1Agent] }));
    expect(result.isError).toBe(false);
    expect(v1.promptAsync).toHaveBeenCalledWith(
      expect.objectContaining({ model: { providerID: 'provider', modelID: 'model' } }),
    );
  });

  it('resumes the validated V1 session without selecting an explicit default model', async () => {
    const lookupSession = vi.fn(async () => ({ sessionId: 'sid-v1', directory: '/tmp/proj', busy: false }));
    const result = await runSubagent(
      { ...args, sessionID: 'sid-v1' },
      deps({
        chain: [v1Agent],
        lookupSession,
        readSessions: async () => [
          {
            sessionId: 'sid-v1',
            agentId: v1Agent.id,
            kind: 'opencode-v1',
            directory: '/tmp/proj',
            description: '',
            createdAt: 1,
            lastUsedAt: 1,
            status: 'idle',
          },
        ],
      }),
    );
    expect(result.isError).toBe(false);
    expect(lookupSession).toHaveBeenCalledTimes(1);
    expect(v1.createSession).not.toHaveBeenCalled();
    expect(v1.promptAsync).toHaveBeenCalledTimes(1);
    expect(v1.promptAsync.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'sid-v1' });
    expect(v1.promptAsync.mock.calls[0]?.[0]).not.toHaveProperty('model');
    expect(v1.patchConfig).not.toHaveBeenCalled();
    expect(lookupSession.mock.invocationCallOrder[0]).toBeLessThan(v1.promptAsync.mock.invocationCallOrder[0]);
  });

  it('passes explicit V2 model selection to creation', async () => {
    const pending = runSubagent({ ...args, providerID: 'provider', modelID: 'model' }, deps());
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    expect(v2.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ providerID: 'provider', modelID: 'model' }),
    );
    captured.onEvent?.({ type: 'session.execution.succeeded', sessionID: 'sid-v2' });
    await pending;
  });

  it('switches a resumed V2 session only after its idle ownership is validated', async () => {
    const sessions = [
      {
        sessionId: 'sid-old',
        agentId: 'a-v2',
        kind: 'opencode-v2' as const,
        directory: '/tmp/proj',
        description: '',
        createdAt: 1,
        lastUsedAt: 1,
        status: 'idle' as const,
      },
    ];
    const lookupSession = vi.fn(async () => ({ sessionId: 'sid-old', directory: '/tmp/proj', busy: false }));
    const pending = runSubagent(
      { ...args, sessionID: 'sid-old', providerID: 'provider', modelID: 'model' },
      deps({ readSessions: async () => sessions, lookupSession }),
    );
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    expect(v2.switchModel).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sid-old', providerID: 'provider', modelID: 'model' }),
    );
    expect(lookupSession.mock.invocationCallOrder[0]).toBeLessThan(v2.switchModel.mock.invocationCallOrder[0]);
    expect(v2.switchModel.mock.invocationCallOrder[0]).toBeLessThan(v2.promptSession.mock.invocationCallOrder[0]);
    captured.onEvent?.({ type: 'session.execution.succeeded', sessionID: 'sid-old' });
    await pending;
  });
  it.each(['success', 'failure', 'stop'])('finishes and retains child metrics after %s', async ending => {
    const report = vi.fn();
    const controller = new AbortController();
    const pending = runSubagent(args, deps({ report, signal: controller.signal }));
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    const tool = { type: 'session.tool.called', sessionID: 'sid-v2', id: 'one', name: 'read' };
    captured.onEvent?.(tool);
    captured.onEvent?.(tool);
    if (ending === 'stop') controller.abort();
    else
      captured.onEvent?.({
        type: ending === 'success' ? 'session.execution.succeeded' : 'session.execution.failed',
        sessionID: 'sid-v2',
      });
    const result = await pending;
    expect(result.isError).toBe(ending !== 'success');
    const final = report.mock.calls.at(-1)?.[0];
    expect(final).toMatchObject({
      targetKind: 'opencode-v2',
      toolCalls: 1,
      startedAt: expect.any(Number),
      finishedAt: expect.any(Number),
    });
    expect(final.finishedAt).toBeGreaterThanOrEqual(final.startedAt);
    const count = report.mock.calls.length;
    captured.onEvent?.({ type: 'session.text.delta', sessionID: 'sid-v2', delta: 'late' });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(report.mock.calls.length).toBe(count);
  });
  it('lists prior child session IDs and statuses without dispatching a prompt', async () => {
    const sessions = [
      {
        sessionId: 'sid-old',
        agentId: 'a-v2',
        kind: 'opencode-v2' as const,
        directory: '/tmp/proj',
        description: 'Prior analysis',
        createdAt: 1,
        lastUsedAt: 2,
        status: 'idle' as const,
      },
    ];
    const result = await runSubagent(
      { description: 'List sessions', prompt: '', action: 'list' },
      deps({ readSessions: async () => sessions }),
    );
    expect(result.isError).toBe(false);
    expect(result.text).toContain('sid-old');
    expect(result.text).toContain('Prior analysis');
    expect(result.text).toContain('idle');
    expect(v2.promptSession).not.toHaveBeenCalled();
  });
  it('空链直接失败并列出原因', async () => {
    const r = await runSubagent(args, deps({ chain: [] }));
    expect(r.isError).toBe(true);
    expect(r.text).toContain('没有可用的外置智能体');
  });

  it('探活全败 → failover 后返回可读错误（列出已试引擎），不建会话', async () => {
    v2.probeService.mockRejectedValueOnce(new Error('down'));
    const r = await runSubagent(args, deps({ chain: [v2Agent] }));
    expect(r.isError).toBe(true);
    expect(r.text).toContain('都不可达');
    expect(r.text).not.toContain(v2Agent.url);
    expect(v2.createSession).not.toHaveBeenCalled();
  });

  it('V2 writes role and page reference to session instructions, not user text', async () => {
    const writeSession = vi.fn(async () => undefined);
    const pending = runSubagent(args, deps({ writeSession }));
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    const body = JSON.stringify(v2.promptSession.mock.calls[0][0]);
    expect(v2.promptSession.mock.calls[0][0].text).toBe(args.prompt);
    expect(body).toContain('notes.md');
    const instructions = v2.putSessionInstructions.mock.calls[0]?.[0];
    expect(instructions?.sessionId).toBe('sid-v2');
    expect(instructions?.value).toContain('<<<page-content');
    expect(instructions?.value).toContain('<<<end-page-content');
    expect(instructions?.value).toContain('github.com');
    expect(instructions?.value).toContain('[a1]');
    expect(instructions?.value).toContain('value="2"');
    expect(instructions?.value).toContain('[redacted]');
    expect(instructions?.value).toContain('BrowserAgent');
    expect(instructions?.value).not.toContain('本会话挂载了');
    expect(v2.putSessionInstructions.mock.invocationCallOrder[0]).toBeLessThan(
      v2.promptSession.mock.invocationCallOrder[0],
    );
    expect(v2.subscribeEvents.mock.invocationCallOrder[0]).toBeLessThan(v2.promptSession.mock.invocationCallOrder[0]);
    expect(v2.fsWrite).not.toHaveBeenCalled();
    const create = v2.createSession.mock.calls[0][0] as { agent?: string };
    expect(create.agent).toBe('build');
    captured.onEvent?.({
      type: 'session.text.ended',
      sessionID: 'sid-v2',
      text: '[结果报告]\n状态：done\n完成：已写入',
    });
    captured.onEvent?.({ type: 'session.execution.succeeded', sessionID: 'sid-v2' });
    const r = await pending;
    expect(r.isError).toBe(false);
    expect(r.text).toContain('状态：done');
    expect(writeSession).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'sid-v2', status: 'idle' }));
  });

  it('fails closed when V2 instructions cannot be attached', async () => {
    v2.putSessionInstructions.mockRejectedValueOnce(new Error('instructions unavailable'));
    const result = await runSubagent(args, deps());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('unknown');
    expect(result.text).toContain('sid-v2');
    expect(v2.promptSession).not.toHaveBeenCalled();
  });

  it('reports a final structured child snapshot after completion and failure', async () => {
    const report = vi.fn();
    const pending = runSubagent(args, deps({ report }));
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ messages: [expect.objectContaining({ role: 'user', text: args.prompt })] }),
    );
    expect(JSON.stringify(report.mock.calls)).not.toContain('page-content');
    captured.onEvent?.({
      type: 'session.text.ended',
      sessionID: 'sid-v2',
      assistantMessageID: 'cm1',
      text: '完成报告',
    });
    captured.onEvent?.({ type: 'session.execution.succeeded', sessionID: 'sid-v2' });
    await pending;
    await vi.waitFor(() => {
      const last = report.mock.calls.at(-1)?.[0] as { messages: Array<{ text: string }>; phase?: string };
      expect(last?.messages.some(m => m.text === '完成报告')).toBe(true);
    });
    const failing = runSubagent(args, deps({ report }));
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    v2.subscribeEvents.mockImplementationOnce(
      (o: { onEvent: (e: Record<string, unknown>) => void; signal?: AbortSignal }) => {
        captured.onEvent = o.onEvent;
        o.onEvent({ type: 'session.execution.failed', sessionID: 'sid-v2', error: { message: '引擎炸了' } });
        return { close: vi.fn() };
      },
    );
    const failed = await failing;
    expect(failed.isError).toBe(true);
    const last = report.mock.calls.at(-1)?.[0] as { messages?: unknown[]; error?: string };
    expect(last?.error).toContain('unknown');
  });

  it('keeps the session ID outside the truncated report body', async () => {
    const pending = runSubagent(args, deps());
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    captured.onEvent?.({ type: 'session.text.ended', sessionID: 'sid-v2', text: 'x'.repeat(10_000) });
    captured.onEvent?.({ type: 'session.execution.succeeded', sessionID: 'sid-v2' });
    expect((await pending).text).toContain('[子会话] sid-v2');
  });

  it('returns a V1 assistant message error as failure, not success after idle', async () => {
    v1.promptAsync.mockImplementationOnce(async () => {
      captured.onV1Event?.({
        type: 'message.updated',
        properties: {
          sessionID: 'sid-v1',
          info: {
            id: 'assistant-1',
            role: 'assistant',
            error: { name: 'APIError', data: { message: 'upstream unavailable' } },
          },
        },
      });
      captured.onV1Event?.({ type: 'session.idle', properties: { sessionID: 'sid-v1' } });
    });
    const result = await runSubagent(args, deps({ chain: [v1Agent] }));
    expect(result.isError).toBe(true);
    expect(result.text).toContain('upstream unavailable');
    expect(result.text).toContain('sid-v1');
  });

  it('does not create a session if stopped while health probing', async () => {
    let release!: (value: { version: string; directory: string }) => void;
    v2.probeService.mockReturnValueOnce(
      new Promise(resolve => {
        release = resolve;
      }),
    );
    const controller = new AbortController();
    let finished = false;
    const pending = runSubagent(args, deps({ signal: controller.signal })).then(result => {
      finished = true;
      return result;
    });
    controller.abort();
    release({ version: 'test', directory: '/tmp/proj' });
    await vi.waitFor(() => expect(finished || captured.onEvent !== undefined).toBe(true));
    captured.onEvent?.({ type: 'session.execution.succeeded', sessionID: 'sid-v2' });
    const result = await pending;
    expect(v2.createSession).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
  });

  it('interrupts again after a delayed V2 prompt admission when stopped', async () => {
    let admitted!: () => void;
    v2.promptSession.mockReturnValueOnce(
      new Promise(resolve => {
        admitted = () => resolve(undefined);
      }),
    );
    const controller = new AbortController();
    let finished = false;
    const pending = runSubagent(args, deps({ signal: controller.signal })).then(result => {
      finished = true;
      return result;
    });
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    controller.abort();
    await vi.waitFor(() => expect(v2.interruptSession).toHaveBeenCalled());
    const before = v2.interruptSession.mock.calls.length;
    const premature = finished;
    admitted();
    const result = await pending;
    expect(premature).toBe(false);
    expect(v2.interruptSession.mock.calls.length).toBeGreaterThan(before);
    expect(result.isError).toBe(true);
  });

  it('探活失败 failover 到链的下一个引擎（V2 不可达 → V1）', async () => {
    v2.probeService.mockRejectedValueOnce(new Error('down'));
    const report = vi.fn();
    const r = await runSubagent(args, deps({ chain: [v2Agent, v1Agent], report }));
    expect(report.mock.calls.every(([child]) => child.targetKind === 'opencode-v1')).toBe(true);
    expect(r.isError).toBe(false);
    expect(v1.promptAsync).toHaveBeenCalled();
    expect(v2.createSession).not.toHaveBeenCalled();
    const sent = v1.promptAsync.mock.calls[0][0];
    expect(sent.text).toBe(args.prompt);
    expect(sent.system).toContain('BrowserAgent');
    expect(sent.agent).toBe('build');
    expect(sent.system).toContain('主会话');
    expect(sent.system).toContain('<<<page-content');
    expect(sent.system).not.toContain('本会话挂载了');
    expect(v1.patchConfig).not.toHaveBeenCalled();
  });

  it('权限询问：autoAllow 时自动 once 且不弹卡片', async () => {
    const ask = vi.fn(
      async (_req: { label: string; action: string; resources: string[] }, _signal: AbortSignal) =>
        'approve-always' as const,
    );
    const pending = runSubagent(args, deps({ autoAllow: true, ask }));
    await vi.waitFor(() => expect(captured.onEvent).toBeDefined());
    captured.onEvent?.({
      type: 'permission.asked',
      sessionID: 'sid-v2',
      id: 'perm-1',
      action: 'bash',
      resources: ['rm -rf /'],
    });
    await vi.waitFor(() => expect(v2.replySessionPermission).toHaveBeenCalled());
    expect(ask).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(v2.replySessionPermission).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'sid-v2', requestId: 'perm-1', decision: 'once' }),
      ),
    );
    captured.onEvent?.({ type: 'session.execution.succeeded', sessionID: 'sid-v2' });
    await pending;
  });

  it('权限询问：卡片 approve → once 应答', async () => {
    const ask = vi.fn(
      async (_req: { label: string; action: string; resources: string[] }, _signal: AbortSignal) => 'approve' as const,
    );
    const pending = runSubagent(args, deps({ ask }));
    await vi.waitFor(() => expect(captured.onEvent).toBeDefined());
    captured.onEvent?.({ type: 'permission.asked', sessionID: 'sid-v2', id: 'perm-2', action: 'edit', resources: [] });
    await vi.waitFor(() => expect(ask).toHaveBeenCalled());
    expect(v2.replySessionPermission).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 'perm-2', decision: 'once' }),
    );
    captured.onEvent?.({ type: 'session.execution.succeeded', sessionID: 'sid-v2' });
    await pending;
  });

  it('超时返回断点报告（含 sessionID 与原因），并打断子会话', async () => {
    vi.useFakeTimers();
    const pending = runSubagent(args, deps({ timeoutSec: 30 }));
    await vi.advanceTimersByTimeAsync(31_000);
    const r = await pending;
    expect(r.isError).toBe(true);
    expect(r.text).toContain('超时');
    expect(r.text).toContain('sid-v2');
    expect(v2.interruptSession).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('sessionID 追问：复用原会话不再新建', async () => {
    const report = vi.fn();
    const sessions = [
      {
        sessionId: 'sid-old',
        agentId: 'a-v2',
        kind: 'opencode-v2' as const,
        directory: '/tmp/proj',
        description: '',
        createdAt: 1,
        lastUsedAt: 1,
        status: 'idle' as const,
      },
    ];
    const pending = runSubagent(
      { ...args, sessionID: 'sid-old' },
      deps({
        chain: [v1Agent, v2Agent],
        report,
        readSessions: vi.fn(async () => sessions),
        lookupSession: vi.fn(async () => ({ sessionId: 'sid-old', directory: '/tmp/proj', busy: false })),
      }),
    );
    await vi.waitFor(() => expect(v2.promptSession).toHaveBeenCalled());
    expect(v2.createSession).not.toHaveBeenCalled();
    expect(v2.promptSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sid-old' }));
    captured.onEvent?.({ type: 'session.execution.succeeded', sessionID: 'sid-old' });
    await pending;
    expect(report.mock.calls.at(-1)?.[0]).toMatchObject({ targetKind: 'opencode-v2' });
    expect(
      report.mock.calls.every(([child]) => child.targetKind === undefined || child.targetKind === 'opencode-v2'),
    ).toBe(true);
  });
});

describe('SUBAGENT_TOOL', () => {
  it('结构化入参：description/prompt 必填，sessionID 可选', () => {
    expect(SUBAGENT_TOOL.name).toBe('subagent');
    const params = SUBAGENT_TOOL.parameters as { required: string[]; properties: Record<string, unknown> };
    expect(params.required).toEqual([]);
    expect(Object.keys(params.properties)).toEqual([
      'action',
      'description',
      'prompt',
      'sessionID',
      'providerID',
      'modelID',
      'recoveryChecked',
    ]);
  });
});
