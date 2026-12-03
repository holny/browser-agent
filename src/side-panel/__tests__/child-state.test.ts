import { expect, it } from 'vitest';
import { INITIAL, reduce } from '../state';
import type { PanelEvent, ToolRow } from '@src/ui/protocol';

it('retains early child rows across message_end and subsequent final row updates', () => {
  const child = {
    messages: [{ id: 's:a', sessionId: 's', text: 'Hello' }],
    phase: 'text' as const,
    targetKind: 'opencode-v1' as const,
  };
  const row: ToolRow = { toolCallId: 't', tool: 'subagent', args: {}, status: 'running', child };
  const send = (event: object) => ({ seq: 1, conversationId: 'c', ...event }) as PanelEvent;
  let state = reduce(INITIAL, send({ type: 'tool_execution_update', messageId: 'a', row }));
  expect(state.entries).toHaveLength(1);
  state = reduce(
    state,
    send({
      type: 'message_end',
      entry: { kind: 'assistant', id: 'a', text: '', at: 'now', tools: [{ ...row, child: undefined }] },
    }),
  );
  state = reduce(
    state,
    send({
      type: 'tool_execution_end',
      messageId: 'a',
      row: { toolCallId: 't', tool: 'subagent', args: {}, status: 'done' },
    }),
  );
  expect(state.entries[0]).toMatchObject({ tools: [{ status: 'done', child }] });
});
