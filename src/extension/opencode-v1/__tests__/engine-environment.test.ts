import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as V1 from '@src/opencode-v1';
import type * as Questions from '@src/opencode-v1/questions';
import { listPermissions, replyPermission, subscribeEvents } from '@src/opencode-v1';
import { runV1Turn } from '../engine';

const harness = vi.hoisted(() => ({
  onEvent: null as null | ((event: { type: string; properties: Record<string, unknown> }) => void),
}));

vi.mock('@src/opencode-v1', async importOriginal => {
  const actual = await importOriginal<typeof V1>();
  return {
    ...actual,
    probeV1Service: vi.fn(async () => undefined),
    listProviders: vi.fn(async () => []),
    listPermissions: vi.fn(async () => []),
    replyPermission: vi.fn(async () => undefined),
    subscribeEvents: vi.fn(async (options: { onEvent: typeof harness.onEvent }) => {
      harness.onEvent = options.onEvent;
      return { close: vi.fn() };
    }),
  };
});

vi.mock('@src/opencode-v1/questions', async importOriginal => ({
  ...(await importOriginal<typeof Questions>()),
  listQuestions: vi.fn(async () => []),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  harness.onEvent = null;
  vi.useRealTimers();
});

describe('V1 native environment system', () => {
  it.each([undefined, 'custom environment'])('sends system %s without changing user text or agent', async system => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    const text = '  用户原文\n\n不要添加页面信息  ';
    const done = runV1Turn({
      conversationId: 'conversation',
      runId: 'run',
      agent: 'plan',
      ...(system ? { system } : {}),
      text,
      signal: new AbortController().signal,
      emit: vi.fn(),
      service: { url: 'http://127.0.0.1:41299', directory: '/work', sessionId: 'session' },
    });
    await vi.waitFor(() => expect(harness.onEvent).not.toBeNull());
    harness.onEvent!({ type: 'server.connected', properties: {} });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    harness.onEvent!({ type: 'session.idle', properties: { sessionID: 'session' } });
    await done;
    const body = JSON.parse(String((fetch.mock.calls[0] as unknown as [unknown, RequestInit])[1].body));
    expect(body).toMatchObject({ text, parts: [{ type: 'text', text }], agent: 'plan' });
    if (system) expect(body.system).toBe(system);
    else {
      expect(body.system).toContain('BrowserAgent');
      expect(body.system).toMatch(/directly/);
      expect(body.system).toMatch(/no browser MCP/i);
      expect(body.system).toMatch(/no BrowserAgent main loop/i);
      expect(body.system).not.toMatch(/subagent|delegated/);
    }
  });

  it('handles direct permissions and withdraws cards on a server reply', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    let askSignal: AbortSignal | undefined;
    const ask = vi.fn((_data: Record<string, unknown>, signal: AbortSignal) => {
      askSignal = signal;
      return new Promise(() => {});
    });
    const done = runV1Turn({
      conversationId: 'c',
      runId: 'r',
      text: 'hello',
      signal: new AbortController().signal,
      emit: vi.fn(),
      requestPermission: ask,
      service: { url: 'http://localhost:4096', directory: '/work', sessionId: 'ses_main' },
    });
    await vi.waitFor(() => expect(harness.onEvent).not.toBeNull());
    harness.onEvent!({ type: 'server.connected', properties: {} });
    harness.onEvent!({
      type: 'permission.asked',
      properties: { id: 'per_a', sessionID: 'ses_main', permission: 'edit', patterns: ['file.ts'], always: ['*.ts'] },
    });
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({ canRemember: true, sessionId: 'ses_main', sourceAgent: 'opencode-v1' }),
      expect.any(AbortSignal),
    );
    harness.onEvent!({ type: 'permission.replied', properties: { requestID: 'per_a', sessionID: 'ses_main' } });
    expect(askSignal?.aborted).toBe(true);
    harness.onEvent!({ type: 'session.idle', properties: { sessionID: 'ses_main' } });
    await done;
    expect(replyPermission).not.toHaveBeenCalled();
    expect(listPermissions).toHaveBeenCalled();
  });

  it('reconnects after stream.ended without marking failure first or resending the prompt', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    const done = runV1Turn({
      conversationId: 'c',
      runId: 'r',
      text: 'hello',
      signal: new AbortController().signal,
      emit: vi.fn(),
      service: { url: 'http://localhost:4096', directory: '/work', sessionId: 'ses_main' },
    });
    await vi.waitFor(() => expect(harness.onEvent).not.toBeNull());
    harness.onEvent!({ type: 'server.connected', properties: {} });
    const initial = vi.mocked(subscribeEvents).mock.calls.length;
    harness.onEvent!({ type: 'stream.ended', properties: {} });
    await vi.advanceTimersByTimeAsync(500);
    expect(subscribeEvents).toHaveBeenCalledTimes(initial + 1);
    harness.onEvent!({ type: 'server.connected', properties: {} });
    harness.onEvent!({ type: 'session.idle', properties: { sessionID: 'ses_main' } });
    expect(await done).toMatchObject({ status: 'done' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('limits repeated stream failures despite connected frames and never repeats the prompt', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    const done = runV1Turn({
      conversationId: 'c',
      runId: 'r',
      text: 'hello',
      signal: new AbortController().signal,
      emit: vi.fn(),
      service: { url: 'http://localhost:4096', directory: '/work', sessionId: 'ses_main' },
    });
    const failed = expect(done).rejects.toContain('event stream kept dropping');
    await vi.waitFor(() => expect(harness.onEvent).not.toBeNull());
    for (let i = 0; i < 11; i++) {
      harness.onEvent!({ type: 'server.connected', properties: {} });
      harness.onEvent!({ type: 'stream.ended', properties: {} });
      await vi.advanceTimersByTimeAsync(10_000);
    }
    await failed;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
