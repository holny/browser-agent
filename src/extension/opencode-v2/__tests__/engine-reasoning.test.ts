// The engine's reasoning streaming against a mocked OpenCode service: reasoning deltas stream on the panel, the
// ended event heals the buffer with the full text, the message persists as reasoning+text parts, and a
// thinking-only message is flushed at the step boundary instead of leaking into the next message.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@src/browser-control';
import type * as openCodeV2 from '@src/opencode-v2';
import type * as Records from '@src/agent/records';
import {
  connectService,
  createSession,
  interruptSession,
  listModels,
  listSessionPermissions,
  promptSession,
  replySessionPermission,
  resolveLocation,
} from '@src/opencode-v2';
import type { PanelEventBody } from '@src/ui/protocol';
import { runV2Turn, type V2TurnOptions } from '../engine';

const BASE = 'http://127.0.0.1:41299';
const SERVER_INFO = {
  version: '0.0.0-test',
  pid: 1,
  hostname: null,
  urls: [BASE],
  paths: { tmp: '/tmp' },
  capabilities: null,
};

const harness = vi.hoisted(() => ({
  sessionId: 'ses_engine',
  onEvent: null as null | ((event: { type: string; sessionID?: string; [key: string]: unknown }) => void),
  written: [] as Array<{ role: string; parts: Array<{ type: string; text?: string }> }>,
}));

vi.mock('@src/agent/records', async importOriginal => {
  const actual = (await importOriginal()) as typeof Records;
  return {
    ...actual,
    RunWriter: class {
      message(message: { role: string; parts: Array<{ type: string; text?: string }> }) {
        harness.written.push(message);
        return Promise.resolve({
          id: `entry-${harness.written.length}`,
          at: 1,
          type: 'message',
          message,
        } as never);
      }
      intent() {
        return Promise.resolve({ id: 'intent', at: 1, type: 'intent' } as never);
      }
      toolResult() {
        return Promise.resolve({ id: 'result', at: 1, type: 'message' } as never);
      }
    },
  };
});

vi.mock('@src/opencode-v2', async importOriginal => {
  const actual = (await importOriginal()) as typeof openCodeV2;
  return {
    ...actual,
    connectService: vi.fn(async () => SERVER_INFO),
    resolveLocation: vi.fn(async () => '/work'),
    createSession: vi.fn(async () => harness.sessionId),
    promptSession: vi.fn(async () => undefined),
    putSessionInstructions: vi.fn(async () => undefined),
    interruptSession: vi.fn(async () => true),
    listModels: vi.fn(async () => []),
    listSessionPermissions: vi.fn(async () => []),
    replySessionPermission: vi.fn(async () => undefined),
    subscribeEvents: vi.fn((options: { onEvent: (event: { type: string }) => void }) => {
      harness.onEvent = options.onEvent;
      return { close: vi.fn() };
    }),
    connectClientMcp: vi.fn((options: { onReady?: () => void }) => {
      options.onReady?.();
      return { ping: vi.fn(), close: vi.fn() };
    }),
  };
});

beforeEach(() => {
  harness.onEvent = null;
  harness.written = [];
  vi.mocked(connectService).mockImplementation(async () => SERVER_INFO);
  vi.mocked(resolveLocation).mockImplementation(async () => '/work');
  vi.mocked(createSession).mockImplementation(async () => harness.sessionId);
  vi.mocked(promptSession).mockImplementation(async () => undefined);
  vi.mocked(interruptSession).mockImplementation(async () => true);
  vi.mocked(listModels).mockImplementation(async () => []);
  vi.mocked(listSessionPermissions).mockImplementation(async () => []);
  vi.mocked(replySessionPermission).mockImplementation(async () => undefined);
});

function setup(agentId?: string) {
  const emit = vi.fn<(event: PanelEventBody) => void>();
  const options: V2TurnOptions = {
    conversationId: 'conv-1',
    runId: 'run-1',
    ...(agentId ? { agentId } : {}),
    text: 'tidy the page',
    turnCap: 3,
    layer: { call: vi.fn() } as unknown as Session,
    border: undefined,
    signal: new AbortController().signal,
    emit,
    requestPermission: vi.fn(async () => 'approve'),
    service: {
      url: BASE,
      password: 'secret',
      directory: '/work',
      model: { providerID: 'prov', modelID: 'model' },
    },
  };
  const run = runV2Turn(options);
  const send = (event: { type: string; [key: string]: unknown }) => harness.onEvent!(event);
  return { run, emit, send };
}

describe('runV2Turn reasoning streaming', () => {
  it('streams reasoning deltas and persists them with the message text', async () => {
    const t = setup('agent-1');
    await vi.waitFor(() => {
      if (!harness.onEvent) throw new Error('the event stream is not subscribed yet');
    });

    t.send({ type: 'session.step.started', sessionID: harness.sessionId });
    t.send({ type: 'session.reasoning.started', sessionID: harness.sessionId, assistantMessageID: 'm1', ordinal: 0 });
    t.send({
      type: 'session.reasoning.delta',
      sessionID: harness.sessionId,
      assistantMessageID: 'm1',
      ordinal: 0,
      delta: '想',
    });
    t.send({
      type: 'session.reasoning.delta',
      sessionID: harness.sessionId,
      assistantMessageID: 'm1',
      ordinal: 0,
      delta: '一下',
    });
    t.send({
      type: 'session.reasoning.ended',
      sessionID: harness.sessionId,
      assistantMessageID: 'm1',
      ordinal: 0,
      text: '想一下',
    });
    t.send({
      type: 'session.text.delta',
      sessionID: harness.sessionId,
      assistantMessageID: 'm1',
      ordinal: 1,
      delta: '好',
    });
    t.send({
      type: 'session.text.ended',
      sessionID: harness.sessionId,
      assistantMessageID: 'm1',
      ordinal: 1,
      text: '好',
    });
    t.send({ type: 'session.step.ended', sessionID: harness.sessionId });
    t.send({ type: 'session.execution.succeeded', sessionID: harness.sessionId });

    await t.run;
    const updates = t.emit.mock.calls.map(([event]) => event).filter(e => e.type === 'message_update');
    expect(updates.some(e => e.type === 'message_update' && e.reasoning === '想')).toBe(true);
    expect(updates.some(e => e.type === 'message_update' && e.reasoning === '想一下' && e.agentId === 'agent-1')).toBe(
      true,
    );
    expect(harness.written).toEqual([
      {
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: '想一下' },
          { type: 'text', text: '好' },
        ],
      },
    ]);
  });

  it('heals the reasoning buffer from the ended event when deltas were missed', async () => {
    const t = setup();
    await vi.waitFor(() => {
      if (!harness.onEvent) throw new Error('the event stream is not subscribed yet');
    });

    t.send({ type: 'session.step.started', sessionID: harness.sessionId });
    t.send({
      type: 'session.reasoning.delta',
      sessionID: harness.sessionId,
      assistantMessageID: 'm1',
      ordinal: 0,
      delta: 'ab',
    });
    // 断线重连后 delta（ephemeral）丢了，ended（durable）带全文兜底。
    t.send({
      type: 'session.reasoning.ended',
      sessionID: harness.sessionId,
      assistantMessageID: 'm1',
      ordinal: 0,
      text: 'abc',
    });
    t.send({
      type: 'session.text.ended',
      sessionID: harness.sessionId,
      assistantMessageID: 'm1',
      ordinal: 1,
      text: 'done',
    });
    t.send({ type: 'session.execution.succeeded', sessionID: harness.sessionId });

    await t.run;
    expect(harness.written[0]?.parts[0]).toEqual({ type: 'reasoning', text: 'abc' });
  });

  it('flushes a thinking-only message at the step boundary instead of leaking it', async () => {
    const t = setup();
    await vi.waitFor(() => {
      if (!harness.onEvent) throw new Error('the event stream is not subscribed yet');
    });

    t.send({ type: 'session.step.started', sessionID: harness.sessionId });
    t.send({
      type: 'session.reasoning.delta',
      sessionID: harness.sessionId,
      assistantMessageID: 'm1',
      ordinal: 0,
      delta: '只想不说',
    });
    t.send({
      type: 'session.reasoning.ended',
      sessionID: harness.sessionId,
      assistantMessageID: 'm1',
      ordinal: 0,
      text: '只想不说',
    });
    t.send({ type: 'session.step.ended', sessionID: harness.sessionId });
    t.send({ type: 'session.step.started', sessionID: harness.sessionId });
    t.send({
      type: 'session.text.ended',
      sessionID: harness.sessionId,
      assistantMessageID: 'm2',
      ordinal: 0,
      text: '第二条',
    });
    t.send({ type: 'session.step.ended', sessionID: harness.sessionId });
    t.send({ type: 'session.execution.succeeded', sessionID: harness.sessionId });

    await t.run;
    expect(harness.written).toEqual([
      { role: 'assistant', parts: [{ type: 'reasoning', text: '只想不说' }] },
      { role: 'assistant', parts: [{ type: 'text', text: '第二条' }] },
    ]);
  });
});
