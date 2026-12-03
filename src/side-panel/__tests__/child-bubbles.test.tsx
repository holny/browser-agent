import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { RowList } from '../Activity';
import { setLanguage, t } from '@src/ui/i18n';
import type { ToolRow } from '@src/ui/protocol';

describe('child messages', () => {
  it('labels a running invocation without child metadata as preparing', () => {
    const html = renderToStaticMarkup(
      <RowList rows={[{ toolCallId: 'pending', tool: 'subagent', args: {}, status: 'running' }]} />,
    );
    expect(html).toContain(t('activity.childPreparing'));
    expect(html).toContain('aria-expanded="false"');
  });
  it.each(['en', 'zh_CN', 'zh_TW'])(
    'renders the exact branded header and every lifecycle capsule in %s',
    async language => {
      await setLanguage(language);
      try {
        for (const tool of ['subagent', 'task']) {
          for (const targetKind of ['opencode-v1', 'opencode-v2'] as const) {
            for (const status of ['running', 'waiting', 'done', 'failed', 'skipped'] as const) {
              const row: ToolRow = {
                toolCallId: 'c',
                tool,
                args: { description: 'PRIVATE TASK' },
                status,
                child: { messages: [], targetKind, toolCalls: 31, startedAt: 1_000, finishedAt: 276_000 },
              };
              const html = renderToStaticMarkup(<RowList rows={[row]} />);
              const label = t(status === 'done' ? 'act.done' : `act.${status}`);
              const engine = targetKind === 'opencode-v1' ? "OpenCode V1" : "OpenCode V2";
              expect(html).toContain('data-role="child-header"');
              expect(html.replace(/<[^>]+>/g, '')).toContain(
                `SubAgent · ${label} · ${engine} · 31 toolcalls · ${t('activity.minutes', { m: 4, s: 35 })}`,
              );
              expect(html).toMatch(new RegExp(`class="[^"]*rounded-full bg-nb-surface[^"]*"[^>]*>${label}</span>`));
              expect(html).toContain('flex-wrap');
              expect(html).not.toContain('PRIVATE TASK');
            }
          }
        }
      } finally {
        await setLanguage('en');
      }
    },
  );
  it('does not guess an engine for historical child rows without target metadata', () => {
    const html = renderToStaticMarkup(
      <RowList rows={[{ toolCallId: 'old', tool: 'task', args: {}, status: 'done', child: { messages: [] } }]} />,
    );
    expect(html).toContain('SubAgent');
    expect(html).not.toContain("OpenCode V1");
    expect(html).not.toContain("OpenCode V2");
  });
  it('renders live zero calls and recovers frozen final metrics', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(276_000);
    try {
      const row = {
        toolCallId: 'c',
        tool: 'subagent',
        args: {},
        status: 'running' as const,
        child: { messages: [], toolCalls: 0, startedAt: 1_000 },
      };
      expect(renderToStaticMarkup(<RowList rows={[row]} />)).toContain('0 toolcalls · 4m 35s');
      const final = JSON.parse(
        JSON.stringify({ ...row, status: 'failed', child: { ...row.child, toolCalls: 31, finishedAt: 276_000 } }),
      );
      clock.mockReturnValue(900_000);
      expect(renderToStaticMarkup(<RowList rows={[final]} />)).toContain('31 toolcalls · 4m 35s');
    } finally {
      clock.mockRestore();
    }
  });
  it('keeps child bodies collapsed by default including legacy messages', () => {
    const html = renderToStaticMarkup(
      <RowList
        rows={[
          {
            toolCallId: 'c',
            tool: 'subagent',
            args: {},
            status: 'running',
            child: {
              messages: [
                { id: 'u', sessionId: 's', role: 'user', text: 'Task' },
                { id: 'a', sessionId: 's', role: 'assistant', text: 'Working' },
                { id: 'old', sessionId: 's', text: 'Old reply' },
              ],
            },
          },
        ]}
      />,
    );
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-role="child-header"');
    expect(html).not.toContain('data-role="child-messages"');
    expect(html).not.toContain('Old reply');
  });
});
