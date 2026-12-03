import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunWriter } from '@src/agent/records';
import { toDisplay } from '@src/agent/display';
import { activeBranch, closeDb, createConversation } from '@src/store';
import type { PanelEventBody } from '@src/ui/protocol';
import { TurnStream } from '../engine-shared';

afterEach(async () => {
  vi.restoreAllMocks();
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

describe('TurnStream message order', () => {
  it('lands each assistant and its tool results before the next assistant even when storage is delayed', async () => {
    const conversation = await createConversation({ mode: 'ask' });
    const writer = new RunWriter(conversation.id, 'run');
    const original = writer.message.bind(writer);
    const gate = Promise.withResolvers<void>();
    vi.spyOn(writer, 'message').mockImplementation(async (message, options) => {
      if (options?.id === 'a1') await gate.promise;
      return original(message, options);
    });
    const events: PanelEventBody[] = [];
    const inflight = new Set<Promise<unknown>>();
    const stream = new TurnStream({ writer, emit: event => events.push(event), inflight });
    for (const [id, text, durationMs] of [
      ['a1', 'First answer', 7500],
      ['a2', 'Second answer', 5200],
      ['a3', 'Final answer', 3000],
    ] as const) {
      stream.messageStart(id);
      stream.appendDelta(text);
      stream.setMeta({ model: { providerId: 'test', model: 'glm-5.3' }, durationMs });
      if (id !== 'a3') {
        stream.toolStart(`tool-${id}`, 'click');
        stream.toolEnd(`tool-${id}`, true, `result-${id}`);
      }
      stream.finalize();
    }
    stream.finishAll();
    await new Promise(resolve => setTimeout(resolve, 30));
    gate.resolve();
    while (inflight.size) await Promise.all([...inflight]);
    const branch = await activeBranch(conversation.id);
    expect(branch.filter(e => e.type === 'message').map(e => e.message.role)).toEqual([
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
    ]);
    expect(toDisplay(branch).map(e => e.id)).toEqual(['a1', 'a2', 'a3']);
    expect(events.filter(e => e.type === 'message_end').map(e => e.entry.id)).toEqual(['a1', 'a2', 'a3']);
    expect(
      toDisplay(branch).map(e => (e.kind === 'assistant' ? [e.text, e.durationMs, e.tools[0]?.status] : null)),
    ).toEqual([
      ['First answer', 7500, 'done'],
      ['Second answer', 5200, 'done'],
      ['Final answer', 3000, undefined],
    ]);
  });
});
