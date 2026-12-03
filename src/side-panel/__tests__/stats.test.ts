// The stats line: TUI-aligned formatting with - placeholders and the 0%-cache segment hidden.
import { describe, expect, it } from 'vitest';
import type { DisplayEntry } from '@src/ui/protocol';
import { contextUsedOf, fmtK, formatStats } from '../stats';

const reply = (over: Partial<Extract<DisplayEntry, { kind: 'assistant' }>> = {}): Extract<DisplayEntry, { kind: 'assistant' }> => ({
  kind: 'assistant',
  id: 'e1',
  text: '答案',
  at: '2026-11-28T00:00:00Z',
  tools: [],
  ...over,
});

describe('formatStats', () => {
  it('renders the full TUI-aligned line', () => {
    const line = formatStats(
      reply({
        model: { providerId: 'zhipu', model: 'glm-5.3-flash' },
        usage: { input: 2000, output: 400, cacheRead: 386600, cacheWrite: 0 },
        durationMs: 18800,
        ttftMs: 9800,
        tps: 0.1,
        cacheRate: 1,
      }),
    );
    expect(line).toBe('glm-5.3-flash · 18.8s · TTFT 9.8s · 389.0K tok · Cache 100% · 0.1 t/s');
  });

  it('hides the cache segment at zero and shows - for missing values', () => {
    const line = formatStats(
      reply({ model: { providerId: 'p', model: 'm' }, usage: { input: 100, output: 5, cacheRead: 0, cacheWrite: 0 } }),
    )!;
    expect(line).toContain('105 tok');
    expect(line).not.toContain('缓存');
    expect(line).toContain('TTFT -');
    expect(line.endsWith('-')).toBe(true);
  });

  it('returns null when there is no data at all', () => {
    expect(formatStats(reply())).toBeNull();
  });

  it('fmtK matches the TUI formatting', () => {
    expect(fmtK(389000)).toBe('389.0K');
    expect(fmtK(1200000)).toBe('1.2M');
    expect(fmtK(860)).toBe('860');
  });

  it('contextUsedOf takes the last assistant entry and skips empties', () => {
    expect(contextUsedOf([reply({ usage: { input: 10, output: 5, cacheRead: 20, cacheWrite: 0 } })])).toBe(35);
    expect(contextUsedOf([reply()])).toBeUndefined();
  });
});
