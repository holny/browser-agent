// 消息统计行与会话上下文的格式化，观感对齐外部引擎 TUI 的五指标行：
// 模型 · 时长 · TTFT · tok · 缓存%（0% 或未知整段隐藏）· t/s；缺失一律 -。
import type { DisplayEntry } from '@src/ui/protocol';
import { t } from '@src/ui/i18n';

type AssistantEntry = Extract<DisplayEntry, { kind: 'assistant' }>;

/** 389.0K / 1.2M / 860 —TUI 同款。 */
export const fmtK = (value: number): string => {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K`;
  return String(value);
};

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/** 一条回复的统计行文本；毫无数据时返回 null（不渲染空行）。 */
export function formatStats(entry: AssistantEntry): string | null {
  const model = entry.model ? entry.model.model : undefined;
  const usage = entry.usage;
  const tokens =
    usage && (usage.input || usage.output || usage.cacheRead || usage.cacheWrite || usage.reasoning)
      ? usage.input + usage.output + (usage.reasoning ?? 0) + usage.cacheRead + usage.cacheWrite
      : undefined;
  const cacheSegment =
    entry.cacheRate !== undefined && entry.cacheRate > 0 ? `${t('stats.cache')} ${Math.round(entry.cacheRate * 100)}%` : null;
  const hasData = Boolean(model || entry.durationMs || entry.ttftMs !== undefined || tokens || entry.tps !== undefined);
  if (!hasData) return null;
  const segments = [
    model ?? '-',
    entry.durationMs ? seconds(entry.durationMs) : '-',
    entry.ttftMs !== undefined ? `TTFT ${seconds(entry.ttftMs)}` : 'TTFT -',
    tokens ? `${fmtK(tokens)} tok` : '-',
    ...(cacheSegment ? [cacheSegment] : []),
    entry.tps !== undefined ? `${entry.tps.toFixed(1)} t/s` : '-',
  ];
  return segments.join(' · ');
}

/** 当前智能体在存储里的归属：老数据没有 agentId 戳，视为内置。 */
const agentOf = (e: DisplayEntry): string | undefined => (e.kind === 'assistant' ? (e.agentId ?? 'builtin') : undefined);

/**
 * 会话级上下文占用：当前智能体最后一条回复的全部 tokens（与统计行的 tok 同口径）。三个引擎的上下文各自独立——
 * 切换智能体后，另一个引擎的历史占用对当前引擎没有意义，只统计当前智能体自己的最近一条。
 */
export function contextUsedOf(entries: DisplayEntry[], agentId?: string): number | undefined {
  const want = agentId ?? 'builtin';
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (agentOf(e) !== want) continue;
    const usage = (e as AssistantEntry).usage;
    if (!usage) continue;
    const used = usage.input + usage.output + (usage.reasoning ?? 0) + usage.cacheRead + usage.cacheWrite;
    return used > 0 ? used : undefined;
  }
  return undefined;
}
