import { describe, expect, it } from 'vitest';
import { SubagentActivity } from '../subagent-activity';

describe('SubagentActivity', () => {
  it('does not promote V1 user or unknown-role text into assistant progress', () => {
    const activity = new SubagentActivity('root');
    activity.prompt('Task');
    activity.receive(
      { type: 'message.updated', properties: { sessionID: 'root', info: { id: 'u', role: 'user' } } },
      'opencode-v1',
    );
    for (const messageID of ['u', 'unknown'])
      activity.receive(
        {
          type: 'message.part.updated',
          properties: { sessionID: 'root', part: { id: messageID, messageID, type: 'text', text: 'USER-ECHO' } },
        },
        'opencode-v1',
      );
    expect(activity.snapshot().phase).toBe('starting');
    expect(activity.snapshot().tail).toBe('');
    expect(activity.snapshot().messages).toMatchObject([{ role: 'user', text: 'Task' }]);
  });
  it('retains distinct assistant messages and reconciles V2 deltas with final snapshots', () => {
    const activity = new SubagentActivity('root');
    activity.receive(
      { type: 'session.text.delta', sessionID: 'root', assistantMessageID: 'm1', delta: 'hello' },
      'opencode-v2',
    );
    activity.receive(
      { type: 'session.text.delta', sessionID: 'root', assistantMessageID: 'm1', delta: ' world' },
      'opencode-v2',
    );
    activity.receive(
      { type: 'session.text.ended', sessionID: 'root', assistantMessageID: 'm1', text: 'hello world' },
      'opencode-v2',
    );
    activity.receive(
      { type: 'session.text.ended', sessionID: 'root', assistantMessageID: 'm2', text: 'second' },
      'opencode-v2',
    );
    expect(activity.snapshot().messages.map(m => m.text)).toEqual(['hello world', 'second']);
  });

  it('retains verified V1 assistant text and structured reasoning deltas', () => {
    const activity = new SubagentActivity('root');
    const receive = (type: string, properties: Record<string, unknown>) =>
      activity.receive({ type, properties }, 'opencode-v1');
    receive('message.updated', { sessionID: 'root', info: { id: 'm1', role: 'assistant' } });
    receive('message.part.updated', {
      sessionID: 'root',
      part: { id: 'p1', messageID: 'm1', type: 'text', text: 'Hello' },
    });
    receive('message.part.delta', { sessionID: 'root', messageID: 'm1', partID: 'p1', field: 'text', delta: ' world' });
    receive('message.part.updated', {
      sessionID: 'root',
      part: { id: 'r1', messageID: 'm1', type: 'reasoning', text: 'secret' },
    });
    receive('message.part.delta', {
      sessionID: 'root',
      messageID: 'm1',
      partID: 'r1',
      field: 'text',
      delta: ' secret',
    });
    expect(activity.snapshot().messages).toMatchObject([
      { type: 'text', text: 'Hello world' },
      { type: 'reasoning', text: 'secret secret' },
    ]);
  });

  it('shows only a latest state for verified descendants and ignores unrelated sessions', () => {
    const activity = new SubagentActivity('root', () => 100);
    activity.receive({ type: 'session.created', sessionID: 'child', parentID: 'root' }, 'opencode-v2');
    activity.receive({ type: 'session.reasoning.delta', sessionID: 'child', delta: 'private thought' }, 'opencode-v2');
    expect(activity.snapshot()).toMatchObject({ phase: 'thinking', sessionId: 'child', depth: 1 });
    expect(activity.snapshot().tail).not.toContain('private thought');
    activity.receive({ type: 'session.tool.called', sessionID: 'unrelated', name: 'evil' }, 'opencode-v2');
    expect(activity.snapshot().phase).toBe('thinking');
    activity.receive({ type: 'session.tool.called', sessionID: 'child', name: 'read' }, 'opencode-v2');
    expect(activity.snapshot()).toMatchObject({ phase: 'tool', detail: 'read' });
  });

  it('bounds its retained output and joins text deltas without token-per-line corruption', () => {
    const activity = new SubagentActivity('root');
    activity.receive({ type: 'session.text.delta', sessionID: 'root', delta: 'hello' }, 'opencode-v2');
    activity.receive({ type: 'session.text.delta', sessionID: 'root', delta: ' world' }, 'opencode-v2');
    expect(activity.snapshot().tail).toBe('hello world');
    activity.receive({ type: 'session.text.delta', sessionID: 'root', delta: 'x'.repeat(20_000) }, 'opencode-v2');
    expect(activity.snapshot().tail.length).toBeLessThanOrEqual(2_000);
  });

  it('deduplicates step usage and sums verified parent and child work', () => {
    let now = 100;
    const activity = new SubagentActivity('root', () => now);
    const root = {
      type: 'session.step.ended',
      sessionID: 'root',
      assistantMessageID: 'm1',
      tokens: { input: 10, output: 2, cache: { read: 90, write: 0 } },
    };
    activity.receive(root, 'opencode-v2');
    activity.receive(root, 'opencode-v2');
    activity.receive({ type: 'session.created', sessionID: 'child', parentID: 'root' }, 'opencode-v2');
    activity.receive(
      {
        type: 'session.step.ended',
        sessionID: 'child',
        assistantMessageID: 'm2',
        tokens: { input: 10, output: 3, cache: { read: 0, write: 0 } },
      },
      'opencode-v2',
    );
    now = 1_100;
    expect(activity.snapshot().metrics).toMatchObject({
      durationMs: 1_000,
      tokens: 115,
      input: 20,
      output: 5,
      cacheRead: 90,
    });
    expect(activity.snapshot().metrics.cacheRate).toBeCloseTo(90 / 110);
  });

  it('overwrites V1 message usage instead of adding cumulative updates twice', () => {
    const activity = new SubagentActivity('root');
    const message = {
      type: 'message.updated',
      properties: {
        sessionID: 'root',
        info: { id: 'm1', role: 'assistant', tokens: { input: 5, output: 1, cache: { read: 10, write: 0 } } },
      },
    };
    activity.receive(message, 'opencode-v1');
    activity.receive(
      {
        ...message,
        properties: {
          ...message.properties,
          info: { ...message.properties.info, tokens: { input: 5, output: 2, cache: { read: 10, write: 0 } } },
        },
      },
      'opencode-v1',
    );
    expect(activity.snapshot().metrics.tokens).toBe(17);
  });

  it('does not invent token or cache statistics when the engine reports none', () => {
    const activity = new SubagentActivity('root');
    expect(activity.snapshot().metrics.tokens).toBeUndefined();
    expect(activity.snapshot().metrics.cacheRate).toBeUndefined();
  });
});
