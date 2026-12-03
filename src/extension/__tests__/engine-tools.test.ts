// The unified tool pipeline against mocked services: both engines land their assistant entry with reasoning, text
// and tool-call parts, the tool result entries follow it in branch order, and the panel's rows carry the output -
// the same shapes the built-in loop writes, so one renderer serves all three engines.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@src/browser-control';
import type * as openCodeV1 from '@src/opencode-v1';
import type * as openCodeV2 from '@src/opencode-v2';
import { abortSession, createSession, listProviders, probeV1Service, promptAsync } from '@src/opencode-v1';
import {
  connectService,
  createSession as createSessionV2,
  interruptSession,
  switchSessionModel,
  listModels,
  listSessionPermissions,
  promptSession,
  replySessionPermission,
  resolveLocation,
} from '@src/opencode-v2';
import type * as Records from '@src/agent/records';
import { readSessionError } from '@src/opencode-v1';
import { runV1Turn, type V1TurnOptions } from '../opencode-v1/engine';
import { runV2Turn, type V2TurnOptions } from '../opencode-v2/engine';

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
  onEvent: null as
    | null
    | ((event: {
        type: string;
        sessionID?: string;
        properties?: Record<string, unknown>;
        [key: string]: unknown;
      }) => void),
  metas: [] as Array<Record<string, unknown> | undefined>,
  written: [] as Array<{
    id?: string;
    role: string;
    parts: Array<{ type: string; text?: string; toolCallId?: string; toolName?: string; input?: unknown }>;
  }>,
  results: [] as Array<{ toolCallId: string; toolName: string; text: string; isError: boolean }>,
}));

vi.mock('@src/agent/records', async importOriginal => {
  const actual = (await importOriginal()) as typeof Records;
  return {
    ...actual,
    RunWriter: class {
      message(
        message: { role: string; parts: Array<{ type: string; text?: string }> },
        options?: { id?: string; meta?: Record<string, unknown> },
      ) {
        const id = options?.id ?? `entry-${harness.written.length + 1}`;
        harness.written.push({ ...message, id });
        harness.metas.push(options?.meta);
        return Promise.resolve({ id, at: 1, type: 'message', message } as never);
      }
      async updateMessage(id: string, message: { role: string; parts: Array<{ type: string; text?: string }> }) {
        const existing = harness.written.find(w => w.id === id);
        if (!existing) throw new Error(`Message entry ${id} does not exist`);
        existing.parts = message.parts;
        return { id, at: 1, type: 'message', message } as never;
      }
      toolResult(toolCallId: string, toolName: string, text: string, isError: boolean) {
        harness.results.push({ toolCallId, toolName, text, isError });
        return Promise.resolve({ id: `result-${harness.results.length}`, at: 1, type: 'message' } as never);
      }
      intent() {
        return Promise.resolve({ id: 'intent', at: 1, type: 'intent' } as never);
      }
    },
  };
});

vi.mock('@src/opencode-v1', async importOriginal => {
  const actual = (await importOriginal()) as typeof openCodeV1;
  return {
    ...actual,
    probeV1Service: vi.fn(async () => ({ version: '0.0.0-test', directory: '/work' })),
    listProviders: vi.fn(async () => [{ id: 'prov', hasKey: true, models: [{ id: 'model' }] }]),
    createSession: vi.fn(async () => ({ id: harness.sessionId })),
    promptAsync: vi.fn(async () => undefined),
    abortSession: vi.fn(async () => undefined),
    subscribeEvents: vi.fn((options: { onEvent: (event: { type: string }) => void }) => {
      harness.onEvent = options.onEvent;
      return Promise.resolve({ close: vi.fn() });
    }),
  };
});

vi.mock('@src/opencode-v2', async importOriginal => {
  const actual = (await importOriginal()) as typeof openCodeV2;
  return {
    ...actual,
    connectService: vi.fn(async () => SERVER_INFO),
    resolveLocation: vi.fn(async () => '/work'),
    createSession: vi.fn(async () => harness.sessionId),
    switchSessionModel: vi.fn(async () => undefined),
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
  harness.metas = [];
  harness.results = [];
  vi.mocked(probeV1Service).mockImplementation(async () => ({ version: '0.0.0-test', directory: '/work' }));
  vi.mocked(listProviders).mockImplementation(
    async () => [{ id: 'prov', hasKey: true, models: [{ id: 'model' }] }] as never,
  );
  vi.mocked(createSession).mockImplementation(async () => ({ id: harness.sessionId }));
  vi.mocked(promptAsync).mockImplementation(async () => undefined);
  vi.mocked(abortSession).mockImplementation(async () => undefined);
  vi.mocked(connectService).mockImplementation(async () => SERVER_INFO);
  vi.mocked(resolveLocation).mockImplementation(async () => '/work');
  vi.mocked(createSessionV2).mockImplementation(async () => harness.sessionId);
  vi.mocked(switchSessionModel).mockImplementation(async () => undefined);
  vi.mocked(promptSession).mockImplementation(async () => undefined);
  vi.mocked(interruptSession).mockImplementation(async () => true);
  vi.mocked(listModels).mockImplementation(async () => []);
  vi.mocked(listSessionPermissions).mockImplementation(async () => []);
  vi.mocked(replySessionPermission).mockImplementation(async () => undefined);
});

const v1Options = (): V1TurnOptions => ({
  conversationId: 'conv-1',
  runId: 'run-1',
  agentId: 'agent-v1',
  text: 'list the files',
  signal: new AbortController().signal,
  emit: vi.fn(),
  service: { url: BASE, directory: '/work' },
});

const v2Options = (): V2TurnOptions => ({
  conversationId: 'conv-1',
  runId: 'run-1',
  agentId: 'agent-v2',
  text: 'list the files',
  turnCap: 3,
  layer: { call: vi.fn() } as unknown as Session,
  border: undefined,
  signal: new AbortController().signal,
  emit: vi.fn(),
  requestPermission: vi.fn(async () => 'approve'),
  service: { url: BASE, password: 'secret', directory: '/work', model: { providerID: 'prov', modelID: 'model' } },
});

const subscribed = () =>
  vi.waitFor(() => {
    if (!harness.onEvent) throw new Error('the event stream is not subscribed yet');
  });

describe('the V1 tool pipeline', () => {
  it('lands the entry with the tool-call part, then the result entry, and re-states the final row', async () => {
    const options = v1Options();
    const run = runV1Turn(options);
    await subscribed();
    const send = (event: { type: string; properties: Record<string, unknown> }) => harness.onEvent!(event);
    const props = (part: Record<string, unknown>) => ({ sessionID: harness.sessionId, part });

    send({
      type: 'message.updated',
      properties: { sessionID: harness.sessionId, info: { id: 'msg_1', role: 'assistant' } },
    });
    send({
      type: 'message.part.updated',
      properties: props({ id: 'p1', messageID: 'msg_1', type: 'reasoning', text: '想想' }),
    });
    send({
      type: 'message.part.updated',
      properties: props({ id: 'p2', messageID: 'msg_1', type: 'text', text: '看一下：' }),
    });
    send({
      type: 'message.part.updated',
      properties: props({
        id: 'p3',
        messageID: 'msg_1',
        type: 'tool',
        callID: 'call_1',
        tool: 'bash',
        state: { status: 'completed', input: { command: 'ls' }, output: 'QuickSort.java' },
      }),
    });
    // 下一条消息开始：前一条（含工具调用部件）此刻落库，结果条目跟在后面。
    send({
      type: 'message.updated',
      properties: { sessionID: harness.sessionId, info: { id: 'msg_2', role: 'assistant' } },
    });
    send({ type: 'session.idle', properties: { sessionID: harness.sessionId } });

    await run;
    // msg_2 没有任何部件，不落空 entry。
    expect(harness.written).toEqual([
      {
        id: 'msg_1',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: '想想' },
          { type: 'text', text: '看一下：' },
          { type: 'tool-call', toolCallId: 'call_1', toolName: 'bash', input: { command: 'ls' } },
        ],
      },
    ]);
    expect(harness.results).toEqual([
      { toolCallId: 'call_1', toolName: 'bash', text: 'QuickSort.java', isError: false },
    ]);
    const events = (options.emit as ReturnType<typeof vi.fn>).mock.calls.map(([event]) => event);
    const endRow = events.find(e => e.type === 'tool_execution_end')?.row;
    expect(endRow).toMatchObject({ toolCallId: 'call_1', tool: 'bash', status: 'done', output: 'QuickSort.java' });
    // message_end（entry 落库）在终态行重发之前，面板先有 entry 行才接得住。
    const entryAt = events.findIndex(e => e.type === 'message_end');
    expect(entryAt).toBeGreaterThanOrEqual(0);
    expect(
      events.slice(entryAt + 1).some(e => e.type === 'tool_execution_end' && e.row?.output === 'QuickSort.java'),
    ).toBe(true);
  });
});

describe('the V2 tool pipeline', () => {
  it('lands the entry with reasoning, text and the tool-call parts, then the result and the final rows', async () => {
    const options = v2Options();
    const run = runV2Turn(options);
    await subscribed();
    const send = (event: { type: string; [key: string]: unknown }) => harness.onEvent!(event);

    send({ type: 'session.step.started', sessionID: harness.sessionId, assistantMessageID: 'msg_1' });
    send({ type: 'session.reasoning.delta', sessionID: harness.sessionId, assistantMessageID: 'msg_1', delta: '想' });
    send({ type: 'session.text.delta', sessionID: harness.sessionId, assistantMessageID: 'msg_1', delta: '编译：' });
    send({ type: 'session.text.ended', sessionID: harness.sessionId, assistantMessageID: 'msg_1', text: '编译：' });
    send({
      type: 'session.tool.called',
      sessionID: harness.sessionId,
      assistantMessageID: 'msg_1',
      id: 'call_1',
      name: 'bash',
      input: { command: 'javac QuickSort.java' },
    });
    send({
      type: 'session.tool.success',
      sessionID: harness.sessionId,
      assistantMessageID: 'msg_1',
      id: 'call_1',
      content: [{ type: 'text', text: '编译通过' }],
    });
    send({ type: 'session.step.ended', sessionID: harness.sessionId, assistantMessageID: 'msg_1' });
    send({ type: 'session.execution.succeeded', sessionID: harness.sessionId });

    await run;
    expect(harness.written).toEqual([
      {
        id: 'msg_1',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: '想' },
          { type: 'text', text: '编译：' },
          { type: 'tool-call', toolCallId: 'call_1', toolName: 'bash', input: { command: 'javac QuickSort.java' } },
        ],
      },
    ]);
    expect(harness.results).toEqual([{ toolCallId: 'call_1', toolName: 'bash', text: '编译通过', isError: false }]);
    const events = (options.emit as ReturnType<typeof vi.fn>).mock.calls.map(([event]) => event);
    const updates = events.filter(e => e.type === 'message_update');
    expect(updates.some(e => e.reasoning === '想' && e.text === '编译：')).toBe(true);
    const endRow = events.find(e => e.type === 'tool_execution_end')?.row;
    expect(endRow).toMatchObject({ toolCallId: 'call_1', tool: 'bash', status: 'done', output: '编译通过' });
    // message_end（entry 落库）之后必有一次终态行重发，面板接得住。
    const entryAt = events.findIndex(e => e.type === 'message_end');
    expect(entryAt).toBeGreaterThanOrEqual(0);
    expect(events.slice(entryAt + 1).some(e => e.type === 'tool_execution_end' && e.row?.output === '编译通过')).toBe(
      true,
    );
  });
});

describe('the V2 subagent feed', () => {
  it("feeds the child session's streamed text into the subagent tool row", async () => {
    const options = v2Options();
    const run = runV2Turn(options);
    await subscribed();
    const send = (event: { type: string; [key: string]: unknown }) => harness.onEvent!(event);

    send({ type: 'session.step.started', sessionID: harness.sessionId, assistantMessageID: 'msg_1' });
    send({ type: 'session.text.ended', sessionID: harness.sessionId, assistantMessageID: 'msg_1', text: '派个活的：' });
    send({
      type: 'session.tool.called',
      sessionID: harness.sessionId,
      assistantMessageID: 'msg_1',
      id: 'call_t',
      name: 'subagent',
      input: { description: '查一下' },
    });
    // 服务端 subagent.ts:196：运行中用 progress 的 metadata.sessionID 登记子会话。
    send({
      type: 'session.tool.progress',
      sessionID: harness.sessionId,
      id: 'call_t',
      metadata: { sessionID: 'ses_child', status: 'running' },
    });
    send({ type: 'session.text.delta', sessionID: 'ses_child', assistantMessageID: 'cmsg_1', delta: '正在查' });
    send({ type: 'session.text.delta', sessionID: 'ses_child', assistantMessageID: 'cmsg_1', delta: '资料…' });
    send({
      type: 'session.text.ended',
      sessionID: 'ses_child',
      assistantMessageID: 'cmsg_1',
      text: '查到了：结果是 42。',
    });
    send({
      type: 'session.tool.success',
      sessionID: harness.sessionId,
      assistantMessageID: 'msg_1',
      id: 'call_t',
      content: [{ type: 'text', text: '子智能体完成：结果是 42。' }],
    });
    send({ type: 'session.step.ended', sessionID: harness.sessionId, assistantMessageID: 'msg_1' });
    send({ type: 'session.execution.succeeded', sessionID: harness.sessionId });

    await run;
    const events = (options.emit as ReturnType<typeof vi.fn>).mock.calls.map(([event]) => event);
    // 子会话的文本进了行输出（节流后的至少一次），最终行被工具结果收口。
    const liveTail = events.filter(
      e =>
        e.type === 'tool_execution_update' &&
        e.row?.child?.messages.some((m: { text: string }) => m.text.includes('正在查')),
    );
    expect(liveTail.length).toBeGreaterThanOrEqual(1);
    const endRow = events.filter(e => e.type === 'tool_execution_end' && e.row?.toolCallId === 'call_t').at(-1)?.row;
    expect(endRow).toMatchObject({
      status: 'done',
      output: '子智能体完成：结果是 42。',
      child: { targetKind: 'opencode-v2' },
    });
    expect(harness.written[0]?.parts.map(p => p.type)).toEqual(['text', 'tool-call']);
    expect(harness.results[0]).toMatchObject({ toolCallId: 'call_t', text: '子智能体完成：结果是 42。' });
  });
});

describe('the V1 subagent feed', () => {
  it("feeds the child session's streamed text into the task tool row", async () => {
    const options = v1Options();
    const run = runV1Turn(options);
    await subscribed();
    const send = (event: { type: string; properties: Record<string, unknown> }) => harness.onEvent!(event);
    const props = (part: Record<string, unknown>) => ({ sessionID: harness.sessionId, part });

    send({
      type: 'message.updated',
      properties: { sessionID: harness.sessionId, info: { id: 'msg_1', role: 'assistant' } },
    });
    send({
      type: 'message.part.updated',
      properties: props({
        id: 'p1',
        messageID: 'msg_1',
        type: 'tool',
        callID: 'call_t',
        tool: 'task',
        state: { status: 'running', input: { description: '查一下' }, metadata: { sessionID: 'ses_child' } },
      }),
    });
    // 子会话的事件顺序与主会话一致：先报消息角色，再建部件（部件类型登记），增量随后。
    send({
      type: 'message.updated',
      properties: { sessionID: 'ses_child', info: { id: 'cmsg_1', role: 'assistant' } },
    });
    send({
      type: 'message.part.updated',
      properties: { sessionID: 'ses_child', part: { id: 'cp1', messageID: 'cmsg_1', type: 'text', text: '' } },
    });
    send({
      type: 'message.part.delta',
      properties: { sessionID: 'ses_child', messageID: 'cmsg_1', partID: 'cp1', field: 'text', delta: '正在查' },
    });
    send({ type: 'session.idle', properties: { sessionID: harness.sessionId } });

    await run;
    const events = (options.emit as ReturnType<typeof vi.fn>).mock.calls.map(([event]) => event);
    const liveTail = events.filter(
      e =>
        e.type === 'tool_execution_update' &&
        e.row?.child?.messages.some((m: { text: string }) => m.text.includes('正在查')),
    );
    expect(liveTail.length).toBeGreaterThanOrEqual(1);
    expect(liveTail.every(e => e.row.child.targetKind === 'opencode-v1')).toBe(true);
  });
});

describe('the V1 message guard', () => {
  it('ignores the user message so it never lands as an assistant entry', async () => {
    const options = v1Options();
    const run = runV1Turn(options);
    await subscribed();
    const send = (event: { type: string; properties: Record<string, unknown> }) => harness.onEvent!(event);

    // user 消息先来（服务端会话历史回放），再是 assistant 消息与正文。
    send({
      type: 'message.updated',
      properties: { sessionID: harness.sessionId, info: { id: 'msg_user', role: 'user' } },
    });
    send({
      type: 'message.part.updated',
      properties: {
        sessionID: harness.sessionId,
        part: { id: 'pu1', messageID: 'msg_user', type: 'text', text: '你做了什么?' },
      },
    });
    send({
      type: 'message.updated',
      properties: { sessionID: harness.sessionId, info: { id: 'msg_1', role: 'assistant' } },
    });
    send({
      type: 'message.part.updated',
      properties: { sessionID: harness.sessionId, part: { id: 'p1', messageID: 'msg_1', type: 'text', text: '回答' } },
    });
    send({ type: 'session.idle', properties: { sessionID: harness.sessionId } });

    await run;
    // user 消息不落库、不进正文流；只有 assistant entry。
    expect(harness.written).toEqual([{ id: 'msg_1', role: 'assistant', parts: [{ type: 'text', text: '回答' }] }]);
    const events = (options.emit as ReturnType<typeof vi.fn>).mock.calls.map(([event]) => event);
    expect(events.some(e => e.type === 'message_start' && e.id === 'msg_user')).toBe(false);
    expect(events.some(e => e.type === 'message_update' && e.text?.includes('你做了什么'))).toBe(false);
  });
});

describe('the V1 fork-order flow', () => {
  it("streams reasoning deltas in the fork's real event order (user message first)", async () => {
    const options = v1Options();
    const run = runV1Turn(options);
    await subscribed();
    const send = (event: { type: string; properties: Record<string, unknown> }) => harness.onEvent!(event);
    const props = (part: Record<string, unknown>) => ({ sessionID: harness.sessionId, part });

    // 真实顺序（4098 实例抓包）：user.updated → user 部件 → assistant.updated → step-start →
    // reasoning 部件（空文本起步）→ 纯 delta 增量（field=text）→ text 部件 → idle。
    send({
      type: 'message.updated',
      properties: { sessionID: harness.sessionId, info: { id: 'msg_u', role: 'user' } },
    });
    send({
      type: 'message.part.updated',
      properties: props({ id: 'prt_u', messageID: 'msg_u', type: 'text', text: '问' }),
    });
    send({
      type: 'message.updated',
      properties: { sessionID: harness.sessionId, info: { id: 'msg_a', role: 'assistant' } },
    });
    send({ type: 'message.part.updated', properties: props({ id: 'prt_ss', messageID: 'msg_a', type: 'step-start' }) });
    send({
      type: 'message.part.updated',
      properties: props({ id: 'prt_r', messageID: 'msg_a', type: 'reasoning', text: '' }),
    });
    send({
      type: 'message.part.delta',
      properties: { sessionID: harness.sessionId, messageID: 'msg_a', partID: 'prt_r', field: 'text', delta: '思考中' },
    });
    send({
      type: 'message.part.delta',
      properties: { sessionID: harness.sessionId, messageID: 'msg_a', partID: 'prt_r', field: 'text', delta: '…' },
    });
    send({
      type: 'message.part.updated',
      properties: props({ id: 'prt_t', messageID: 'msg_a', type: 'text', text: '' }),
    });
    send({
      type: 'message.part.delta',
      properties: {
        sessionID: harness.sessionId,
        messageID: 'msg_a',
        partID: 'prt_t',
        field: 'text',
        delta: '答案 2。',
      },
    });
    send({ type: 'session.idle', properties: { sessionID: harness.sessionId } });

    await run;
    expect(harness.written).toEqual([
      {
        id: 'msg_a',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: '思考中…' },
          { type: 'text', text: '答案 2。' },
        ],
      },
    ]);
  });
});

describe('readSessionError', () => {
  it("unwraps the service's NamedError shape and carries the upstream detail", () => {
    // 服务的 APIError 是 NamedError：{name, data:{message, statusCode, responseBody}}。
    const err = readSessionError({
      sessionID: 'ses_x',
      error: {
        name: 'APIError',
        data: {
          message: 'provider overloaded',
          statusCode: 529,
          isRetryable: true,
          responseBody: '{"error":"upstream"}',
        },
      },
    });
    expect(err).toMatchObject({
      sessionID: 'ses_x',
      message: 'the V1 engine reported an error',
      detail: 'HTTP 529',
    });
    // 顶层 message 的旧形状仍然兼容。
    expect(readSessionError({ sessionID: 'ses_x', error: { message: 'plain' } })).toMatchObject({
      message: 'the V1 engine reported an error',
    });
    // 什么细节都没有时退回 name，且不带 detail。
    const bare = readSessionError({ sessionID: 'ses_x', error: { name: 'APIError' } });
    expect(bare?.message).toBe('the V1 engine reported an error');
    expect(bare?.detail).toBeUndefined();
  });
});

describe('the V2 step metrics', () => {
  it('stamps the routing metrics and tokens onto the entry meta', async () => {
    const options = v2Options();
    const run = runV2Turn(options);
    await subscribed();
    const send = (event: { type: string; [key: string]: unknown }) => harness.onEvent!(event);

    send({ type: 'session.step.started', sessionID: harness.sessionId, assistantMessageID: 'msg_1' });
    send({ type: 'session.text.ended', sessionID: harness.sessionId, assistantMessageID: 'msg_1', text: '好了' });
    send({
      type: 'session.step.ended',
      sessionID: harness.sessionId,
      assistantMessageID: 'msg_1',
      cost: 0.02,
      tokens: { input: 1000, output: 200, reasoning: 50, cache: { read: 800, write: 0 } },
      routing: {
        model: 'zhipu/glm-5.3-flash',
        ok: true,
        attempt: 1,
        attempts: 1,
        running: false,
        startedAt: 0,
        durationMs: 18800,
        ttftMs: 9800,
        tokens: null,
        cacheHitRate: 0.8,
        tps: 21.3,
      },
    });
    send({ type: 'session.execution.succeeded', sessionID: harness.sessionId });

    await run;
    expect(harness.metas[0]).toMatchObject({
      model: { providerId: 'zhipu', model: 'glm-5.3-flash' },
      usage: { input: 1000, output: 200, reasoning: 50, cacheRead: 800, cacheWrite: 0, cost: 0.02 },
      durationMs: 18800,
      ttftMs: 9800,
      tps: 21.3,
      cacheRate: 0.8,
    });
  });
});

describe('the V2 chosen model', () => {
  it('creates fresh sessions with the panel model and switches reused ones', async () => {
    const options = v2Options();
    const reuseOptions: V2TurnOptions = {
      ...options,
      service: { ...options.service, model: { providerID: 'zhipu', modelID: 'glm-5.3-flash' }, sessionId: 'ses_reuse' },
    };
    const run = runV2Turn(reuseOptions);
    await vi.waitFor(() => {
      if (!harness.onEvent) throw new Error('the event stream is not subscribed yet');
    });
    const send = (event: { type: string; [key: string]: unknown }) => harness.onEvent!(event);
    // 复用会话：事件属于 ses_reuse，引擎按它过滤。
    send({ type: 'session.text.ended', sessionID: 'ses_reuse', text: 'ok' });
    send({ type: 'session.execution.succeeded', sessionID: 'ses_reuse' });
    await run;
    // 复用会话：面板选的模型经 switchModel 端点切到会话上。
    expect(vi.mocked(switchSessionModel)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(switchSessionModel).mock.calls[0][0]).toMatchObject({
      sessionId: 'ses_reuse',
      providerID: 'zhipu',
      modelID: 'glm-5.3-flash',
    });
    expect(vi.mocked(createSessionV2)).not.toHaveBeenCalled();
  });

  it('creates a fresh session carrying the panel model when there is no session yet', async () => {
    const options = v2Options();
    const freshOptions: V2TurnOptions = {
      ...options,
      service: { ...options.service, model: { providerID: 'zhipu', modelID: 'glm-5.3-flash' } },
    };
    const run = runV2Turn(freshOptions);
    await vi.waitFor(() => {
      if (!harness.onEvent) throw new Error('the event stream is not subscribed yet');
    });
    const send = (event: { type: string; [key: string]: unknown }) => harness.onEvent!(event);
    send({ type: 'session.text.ended', sessionID: harness.sessionId, text: 'ok' });
    send({ type: 'session.execution.succeeded', sessionID: harness.sessionId });
    await run;
    expect(vi.mocked(createSessionV2)).toHaveBeenCalledWith(
      expect.objectContaining({ providerID: 'zhipu', modelID: 'glm-5.3-flash' }),
    );
    expect(vi.mocked(switchSessionModel)).not.toHaveBeenCalled();
  });
});

describe('the V1 error capture (fork shapes)', () => {
  it('fails on a session.error whose error is a NamedError without top-level message', async () => {
    const options = v1Options();
    const run = runV1Turn(options);
    await subscribed();
    const send = (event: { type: string; properties: Record<string, unknown> }) => harness.onEvent!(event);
    send({
      type: 'message.updated',
      properties: { sessionID: harness.sessionId, info: { id: 'msg_1', role: 'assistant' } },
    });
    // fork 实测形状：{name, data:{message}}，无顶层 message。
    send({
      type: 'session.error',
      properties: {
        sessionID: harness.sessionId,
        error: { name: 'APIError', data: { message: 'unsupported package for openai', isRetryable: false } },
      },
    });
    await run;
    expect(harness.written).toEqual([]);
  });

  it('fails on a message-level error carried by message.updated', async () => {
    const options = v1Options();
    const run = runV1Turn(options);
    await subscribed();
    const send = (event: { type: string; properties: Record<string, unknown> }) => harness.onEvent!(event);
    send({
      type: 'message.updated',
      properties: { sessionID: harness.sessionId, info: { id: 'msg_1', role: 'assistant' } },
    });
    send({
      type: 'message.updated',
      properties: {
        sessionID: harness.sessionId,
        info: {
          id: 'msg_1',
          role: 'assistant',
          error: { name: 'APIError', data: { message: 'unsupported package for openai' } },
        },
      },
    });
    await run;
    expect(harness.written).toEqual([]);
  });
});
