import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DisplayEntry } from '@src/ui/protocol';
import { Transcript, turnCopies } from '../Transcript';

const at = '2026-12-02T10:00:00Z';
const user = (id: string): DisplayEntry => ({ kind: 'user', id, text: id, at });
const reply = (id: string, text: string): DisplayEntry => ({ kind: 'assistant', id, text, at, tools: [] });

describe('turn copy', () => {
  it('collects raw main replies across files and notices without crossing user boundaries', () => {
    const entries: DisplayEntry[] = [
      user('u1'),
      reply('a1', 'First\n```js\nrun()\n```'),
      { kind: 'download', id: 'd', name: 'file', downloadId: 1, bytes: 1, at },
      reply('a2', 'Quoted subagent result'),
      { kind: 'notice', id: 'n', text: 'Interrupted', tone: 'error', at },
      reply('a3', ''),
      user('u2'),
      reply('a4', 'Second'),
    ];
    expect(turnCopies(entries, null)).toEqual(
      new Map([
        ['a3', 'First\n```js\nrun()\n```\n\nQuoted subagent result'],
        ['a4', 'Second'],
      ]),
    );
    const html = renderToStaticMarkup(<Transcript entries={entries} streaming={null} />);
    expect(html.match(/aria-label="Copy"/g)).toHaveLength(4);
  });

  it('replaces live text and excludes empty tool-only turns', () => {
    const entries = [user('u1'), reply('a1', 'old'), user('u2'), reply('a2', '')];
    expect(turnCopies(entries, { id: 'a1', text: 'live' })).toEqual(new Map([['a1', 'live']]));
  });

  it('excludes child messages while retaining main replies across a file and notice', () => {
    const parent = reply('a1', 'Parent before');
    if (parent.kind !== 'assistant') throw new Error('expected assistant');
    parent.tools = [
      {
        toolCallId: 'child',
        tool: 'subagent',
        args: {},
        status: 'done',
        child: { messages: [{ id: 'c', sessionId: 's', role: 'assistant', text: 'Child secret' }] },
      },
    ];
    expect(
      turnCopies(
        [
          user('u1'),
          parent,
          { kind: 'download', id: 'd', name: 'file', downloadId: 1, bytes: 1, at },
          reply('a2', 'Parent after'),
          { kind: 'notice', id: 'n', text: 'Notice text', tone: 'info', at },
          user('u2'),
          reply('a3', 'Next turn'),
        ],
        null,
      ),
    ).toEqual(
      new Map([
        ['n', 'Parent before\n\nParent after'],
        ['a3', 'Next turn'],
      ]),
    );
  });
});
