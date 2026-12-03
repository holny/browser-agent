import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DisplayEntry } from '@src/ui/protocol';
import { Transcript } from '../Transcript';

type Assistant = Extract<DisplayEntry, { kind: 'assistant' }>;
const reply = (id: string, text: string, durationMs: number, tools: Assistant['tools'] = []): Assistant => ({
  kind: 'assistant',
  id,
  text,
  at: '2026-12-02T10:00:00Z',
  model: { providerId: 'test', model: 'glm-5.3' },
  durationMs,
  tools,
});

describe('per-message transcript statistics', () => {
  it('places the originating turn statistics after its done summary exactly once', () => {
    const entries = [
      reply('first', 'Earlier turn', 3000),
      reply('origin', 'Work finished', 7500, [{ toolCallId: 'd', tool: 'done', args: {}, status: 'done' }]),
      { ...reply('summary', 'Final summary', 0), model: undefined, durationMs: undefined, summaryOf: 'origin' },
    ];
    const html = renderToStaticMarkup(<Transcript entries={entries} streaming={null} />);
    expect(html.match(/data-role="message-stats"/g)).toHaveLength(2);
    expect(html.indexOf('Final summary')).toBeLessThan(html.indexOf('7.5s'));
    expect(html.match(/7\.5s/g)).toHaveLength(1);
  });

  it('attributes a done-only reply and leaves unrelated or missing origins untouched', () => {
    const entries = [
      reply('origin', '', 5200, [{ toolCallId: 'd', tool: 'done', args: {}, status: 'done' }]),
      { ...reply('summary', 'Final summary', 0), model: undefined, summaryOf: 'origin' },
      { ...reply('orphan', 'Unknown origin', 0), model: undefined, summaryOf: 'missing' },
    ];
    const html = renderToStaticMarkup(<Transcript entries={entries} streaming={null} />);
    expect(html.match(/data-role="message-stats"/g)).toHaveLength(1);
    expect(html.indexOf('Final summary')).toBeLessThan(html.indexOf('5.2s'));
  });
  it('keeps each message text immediately followed by its own stats before its tools across turns', () => {
    const entries: DisplayEntry[] = [
      { kind: 'user', id: 'u1', text: 'First question', at: '2026-12-02T09:59:00Z' },
      reply('a1', 'First answer', 7500, [{ toolCallId: 't1', tool: 'click', args: {}, status: 'done' }]),
      reply('a2', 'Final answer', 5200),
      { kind: 'user', id: 'u2', text: 'Second question', at: '2026-12-02T10:01:00Z' },
      reply('a3', 'Second answer', 3000),
    ];
    const html = renderToStaticMarkup(<Transcript entries={entries} streaming={null} />);
    expect(html.indexOf('7.5s')).toBeLessThan(html.indexOf('<ul'));
    for (const [id, answer, duration] of [
      ['a1', 'First answer', '7.5s'],
      ['a2', 'Final answer', '5.2s'],
      ['a3', 'Second answer', '3.0s'],
    ]) {
      const start = html.indexOf(`data-message-id="${id}"`);
      expect(start).toBeGreaterThan(-1);
      const next = html.indexOf('data-message-id=', start + 1);
      const message = html.slice(start, next < 0 ? undefined : next);
      expect(message.indexOf(answer)).toBeLessThan(message.indexOf(duration));
      expect(message.match(/data-role="message-stats"/g)).toHaveLength(1);
      if (id === 'a1') expect(message.indexOf(duration)).toBeLessThan(message.indexOf('<ul'));
    }
    expect(html.match(/data-role="message-stats"/g)).toHaveLength(3);
  });

  it('does not render detached statistics for empty or hidden done-only replies', () => {
    const html = renderToStaticMarkup(
      <Transcript
        entries={[
          reply('empty', '', 7500),
          reply('done', '', 5200, [{ toolCallId: 'done', tool: 'done', args: {}, status: 'done' }]),
          reply('final', 'Final answer', 3000),
        ]}
        streaming={null}
      />,
    );
    expect(html).not.toContain('7.5s');
    expect(html).not.toContain('5.2s');
    expect(html).toContain('Final answer');
    expect(html.match(/data-role="message-stats"/g)).toHaveLength(1);
  });

  it('replaces the live text by message ID without duplicating its final text or stats', () => {
    const entry = reply('final', 'Stored answer', 5200);
    const live = renderToStaticMarkup(
      <Transcript entries={[entry]} streaming={{ id: 'final', text: 'Live answer' }} />,
    );
    expect(live).toContain('Live answer');
    expect(live).not.toContain('Stored answer');
    expect(live).not.toContain('5.2s');
    const ended = renderToStaticMarkup(<Transcript entries={[entry]} streaming={null} />);
    expect(ended.match(/Stored answer/g)).toHaveLength(1);
    expect(ended.match(/5\.2s/g)).toHaveLength(1);
  });
});
