import { describe, expect, it } from 'vitest';
import { ChildMessages } from '../child-messages';
import { TurnStream } from '../engine-shared';

describe('child assistant messages', () => {
  it.each(['opencode-v1', 'opencode-v2'] as const)('does not retain reflected failed-tool titles for %s', kind => {
    const feed = new ChildMessages('s');
    feed.receive(
      kind === 'opencode-v1'
        ? {
            type: 'message.part.updated',
            properties: {
              part: {
                sessionID: 's',
                messageID: 'a',
                id: 'p',
                callID: 'c',
                type: 'tool',
                tool: 'read',
                state: { status: 'error', title: 'fixture-secret', error: 'fixture-secret' },
              },
            },
          }
        : {
            type: 'session.tool.failed',
            sessionID: 's',
            id: 'c',
            name: 'read',
            title: 'fixture-secret',
            error: { message: 'fixture-secret' },
          },
      kind,
    );
    expect(feed.snapshot().messages[0].status).toBe('failed');
    expect(JSON.stringify(feed.snapshot())).not.toContain('fixture-secret');
  });
  it('normalizes V1 tool states, safe bounded titles and timing without retaining input/output', () => {
    const feed = new ChildMessages('s', () => 2000);
    const send = (state: Record<string, unknown>) =>
      feed.receive(
        {
          type: 'message.part.updated',
          properties: {
            part: { sessionID: 's', messageID: 'a', id: 'p', callID: 'c', type: 'tool', tool: 'read', state },
          },
        },
        'opencode-v1',
      );
    send({ status: 'pending', input: { secret: 'RAW-ARGS' } });
    expect(feed.snapshot().messages[0]).toMatchObject({ type: 'tool', status: 'preparing' });
    send({ status: 'running', title: 'Read\nfile', time: { start: 1000 } });
    expect(feed.snapshot().messages[0]).toMatchObject({ status: 'running', title: 'Read file' });
    send({ status: 'completed', output: 'RAW-OUTPUT', time: { start: 1000, end: 3000 } });
    expect(feed.snapshot()).toMatchObject({
      toolCalls: 1,
      messages: [{ status: 'done', title: 'Read file', finishedAt: 3000 }],
    });
    expect(JSON.stringify(feed.snapshot())).not.toMatch(/RAW-ARGS|RAW-OUTPUT/);
  });
  it('keeps text on either side of a tool in event order and reconciles a final snapshot', () => {
    const feed = new ChildMessages('s');
    for (const event of [
      { type: 'session.text.delta', delta: 'Before' },
      { type: 'session.tool.called', id: 'tool', name: 'read' },
      { type: 'session.text.delta', delta: ' after' },
      { type: 'session.text.ended', text: 'Before after' },
    ])
      feed.receive({ ...event, sessionID: 's', assistantMessageID: 'a' }, 'opencode-v2');
    expect(feed.snapshot().messages.map(m => (m.type === 'tool' ? m.tool : m.text))).toEqual([
      'Before',
      'read',
      ' after',
    ]);
  });
  it('retains ordered reasoning and safe tool lifecycle without raw payloads', () => {
    const feed = new ChildMessages('s', () => 1000);
    for (const event of [
      { type: 'session.reasoning.delta', delta: 'Considering' },
      { type: 'session.reasoning.ended', text: 'Considering options' },
      { type: 'session.tool.input.started', id: 'c', name: 'bash' },
      { type: 'session.tool.called', id: 'c', name: 'bash', input: { command: 'SECRET' } },
      { type: 'session.tool.success', id: 'c', name: 'bash', content: [{ type: 'text', text: 'HIDDEN' }] },
      { type: 'session.text.ended', text: 'Done' },
    ])
      feed.receive({ ...event, sessionID: 's', assistantMessageID: 'a' }, 'opencode-v2');
    expect(feed.snapshot().messages).toMatchObject([
      { type: 'reasoning', text: 'Considering options' },
      { type: 'tool', tool: 'bash', status: 'done', startedAt: 1000, finishedAt: 1000 },
      { text: 'Done' },
    ]);
    expect(JSON.stringify(feed.snapshot())).not.toMatch(/SECRET|HIDDEN/);
  });
  it.each(['opencode-v1', 'opencode-v2'] as const)('counts stable tool IDs once and freezes %s metrics', kind => {
    let now = 1_000;
    const feed = new ChildMessages('s', () => now, kind);
    expect(feed.snapshot()).toMatchObject({ targetKind: kind, toolCalls: 0, startedAt: 1_000 });
    const send = (id: string) =>
      feed.receive(
        kind === 'opencode-v1'
          ? {
              type: 'message.part.updated',
              properties: { part: { sessionID: 's', id: `p-${id}`, callID: id, type: 'tool' } },
            }
          : { type: 'session.tool.called', sessionID: 's', id },
        kind,
      );
    send('one');
    send('one');
    send('two');
    feed.receive({ type: 'session.tool.progress', sessionID: 's', id: 'status' }, kind);
    feed.receive({ type: 'session.text.delta', sessionID: 's', delta: 'text' }, kind);
    feed.receive({ type: 'session.tool.called', sessionID: 'other', id: 'foreign' }, kind);
    now = 276_000;
    feed.finish();
    now = 500_000;
    feed.finish();
    expect(JSON.parse(JSON.stringify(feed.snapshot()))).toMatchObject({
      targetKind: kind,
      toolCalls: 2,
      startedAt: 1_000,
      finishedAt: 276_000,
    });
  });
  it('shows the submitted prompt, reasoning and live assistant text while excluding tool payloads', () => {
    const feed = new ChildMessages('s');
    feed.prompt('Do the task');
    feed.receive({ type: 'session.reasoning.delta', sessionID: 's', delta: 'private reasoning' }, 'opencode-v2');
    feed.receive({ type: 'session.tool.called', sessionID: 's', output: 'private output' }, 'opencode-v2');
    feed.receive(
      { type: 'session.text.delta', sessionID: 's', assistantMessageID: 'a', delta: 'Working' },
      'opencode-v2',
    );
    expect(feed.snapshot().messages.map(({ role, text }) => ({ role, text }))).toEqual([
      { role: 'user', text: 'Do the task' },
      { role: 'assistant', text: 'private reasoning' },
      { role: 'assistant', text: 'Working' },
    ]);
  });
  it('retains a child snapshot with the external engine tool result', async () => {
    const results: unknown[][] = [];
    const inflight = new Set<Promise<unknown>>();
    const writer = {
      message: async (message: unknown, options: { id: string }) => ({
        type: 'message',
        id: options.id,
        at: '',
        message,
      }),
      toolResult: async (...args: unknown[]) => {
        results.push(args);
      },
    };
    const stream = new TurnStream({ emit: () => undefined, writer: writer as never, inflight });
    stream.messageStart('parent');
    stream.toolStart('call', 'task');
    const child = {
      messages: [{ id: 'm', sessionId: 's', text: 'work' }],
      targetKind: 'opencode-v2' as const,
      toolCalls: 31,
      startedAt: 1_000,
      finishedAt: 276_000,
    };
    stream.childMessages('call', child);
    stream.toolEnd('call', true, 'parent result');
    stream.finishAll();
    while (inflight.size) await Promise.all([...inflight]);
    expect(results[0]).toEqual(['call', 'task', 'parent result', false, { child }]);
  });
  it('settles an unfinished child on parent stop and stores its metrics', async () => {
    const results: unknown[][] = [];
    const inflight = new Set<Promise<unknown>>();
    const writer = {
      message: async (message: unknown, options: { id: string }) => ({
        type: 'message',
        id: options.id,
        at: '',
        message,
      }),
      toolResult: async (...args: unknown[]) => {
        results.push(args);
      },
    };
    const stream = new TurnStream({ emit: () => undefined, writer: writer as never, inflight });
    stream.messageStart('parent');
    stream.toolStart('call', 'task');
    stream.childMessages('call', { messages: [], toolCalls: 0, startedAt: 1_000 });
    stream.finishAll();
    while (inflight.size) await Promise.all([...inflight]);
    expect(results[0]).toMatchObject([
      'call',
      'task',
      expect.any(String),
      true,
      { child: { toolCalls: 0, startedAt: 1_000, finishedAt: expect.any(Number) } },
    ]);
  });
  it('reconciles V2 snapshots by message ID without token newlines or duplicated text', () => {
    const feed = new ChildMessages('s');
    for (const event of [
      { type: 'session.text.delta', assistantMessageID: 'a', delta: 'Hello' },
      { type: 'session.text.delta', assistantMessageID: 'a', delta: ' world' },
      { type: 'session.text.ended', assistantMessageID: 'a', text: 'Hello world' },
      { type: 'session.text.ended', assistantMessageID: 'a', text: 'Hello world' },
      { type: 'session.text.ended', assistantMessageID: 'b', text: '**Done**' },
      { type: 'session.reasoning.delta', delta: 'PRIVATE' },
      { type: 'session.tool.called', input: 'SECRET', output: 'HIDDEN' },
    ])
      feed.receive({ ...event, sessionID: 's' }, 'opencode-v2');
    expect(feed.snapshot().messages.map(m => m.text)).toEqual(['Hello world', '**Done**', 'PRIVATE']);
  });

  it('only accepts known assistant text parts in V1, combining parts in one message', () => {
    const feed = new ChildMessages('s');
    const send = (type: string, properties: Record<string, unknown>) =>
      feed.receive({ type, properties: { sessionID: 's', ...properties } }, 'opencode-v1');
    send('message.updated', { info: { id: 'u', role: 'user' } });
    send('message.part.updated', { part: { id: 'up', messageID: 'u', type: 'text', text: 'PRIVATE USER' } });
    send('message.updated', { info: { id: 'a', role: 'assistant' } });
    send('message.part.updated', { part: { id: 'r', messageID: 'a', type: 'reasoning', text: 'PRIVATE REASON' } });
    send('message.part.delta', { partID: 'r', messageID: 'a', field: 'text', delta: 'PRIVATE DELTA' });
    send('message.part.updated', { part: { id: 'p', messageID: 'a', type: 'text', text: 'Hello' } });
    send('message.part.delta', { partID: 'p', messageID: 'a', field: 'text', delta: ' world' });
    send('message.part.updated', { part: { id: 'p', messageID: 'a', type: 'text', text: 'Hello world' } });
    send('message.part.updated', { part: { id: 'q', messageID: 'a', type: 'text', text: '!' } });
    expect(feed.snapshot().messages.map(m => m.text)).toEqual(['PRIVATE REASONPRIVATE DELTA', 'Hello world', '!']);
  });

  it('bounds retained content and signals truncation without growing on rejected IDs', () => {
    const feed = new ChildMessages('s');
    for (let i = 0; i < 150; i++)
      feed.receive(
        { type: 'session.text.ended', sessionID: 's', assistantMessageID: String(i), text: 'x'.repeat(2000) },
        'opencode-v2',
      );
    const snapshot = feed.snapshot();
    expect(snapshot.messages.length).toBeLessThanOrEqual(100);
    expect(snapshot.messages.reduce((n, m) => n + m.text.length, 0)).toBeLessThanOrEqual(100_000);
    expect(snapshot.truncated).toBe(true);
  });
});
