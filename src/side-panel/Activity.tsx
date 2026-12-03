// The activity block: a status line for the run, "Thinking…", "Working…" or "Waiting for you…" with the time so far
// while it works, then "Worked for 12s", which opens one row per tool call in plain language, with its status, the
// effect when the page did not react, how a write was allowed, and on expanding, the arguments (typed values masked),
// the receipt and the error hint. Page strings are text nodes only.
import { useEffect, useState } from 'react';
import type { ToolRow } from '@src/ui/protocol';
import { t } from '@src/ui/i18n';
import type { MessageKey } from '@src/ui/i18n';
import { activityLine, maskArgs } from './activity-label';
import { ChevronIcon, SpinnerIcon } from '@src/ui/icons';
import { Markdown } from './Markdown';

/** What a working run is doing: waiting for the model, running a tool, or waiting for the user's answer. */
export type Phase = 'thinking' | 'working' | 'waiting';

const PHASES: Record<Phase, MessageKey> = {
  thinking: 'panel.thinking',
  working: 'activity.working',
  waiting: 'activity.waiting',
};

const ICONS: Record<ToolRow['status'], string> = { running: '…', done: '✓', failed: '✗', skipped: '–', waiting: '!' };
const TONES: Record<ToolRow['status'], string> = {
  running: 'text-nb-link',
  done: 'text-emerald-600 dark:text-emerald-400',
  failed: 'text-red-600 dark:text-red-400',
  skipped: 'text-nb-muted',
  waiting: 'text-amber-600 dark:text-amber-400',
};
const STATUS: Partial<Record<ToolRow['status'], Parameters<typeof t>[0]>> = {
  running: 'act.running',
  waiting: 'act.waiting',
  skipped: 'act.skipped',
  failed: 'act.failed',
};

/** The phase of a working run from its rows: a card waiting for the user, then a tool running, else the model. */
export function phaseOf(rows: ToolRow[], waiting: boolean): Phase {
  if (waiting || rows.some(r => r.status === 'waiting')) return 'waiting';
  return rows.some(r => r.status === 'running') ? 'working' : 'thinking';
}

/** "4s", "2m 5s", "1h 3m". */
export function elapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return t('activity.hours', { h, m });
  if (m) return t('activity.minutes', { m, s });
  return t('activity.seconds', { s });
}

/** The current time, every second while `live`. */
function useNow(live: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  return now;
}

/**
 * `phase` is set while the run works and `start` is when it began, in ms; `end`, when its last reply came, gives
 * "Worked for" once it has stopped.
 */
export function Activity({ rows, phase, start, end }: { rows: ToolRow[]; phase?: Phase; start: number; end?: number }) {
  const [open, setOpen] = useState(false);
  const now = useNow(!!phase);
  const time = elapsed((phase ? now : (end ?? start)) - start);
  const status = phase ? (
    <>
      <SpinnerIcon size={14} className="text-nb-link motion-safe:animate-spin" />
      <span>{t(PHASES[phase])}</span>
      <span className="tabular-nums opacity-60">{time}</span>
    </>
  ) : (
    <span>{t('activity.worked', { time })}</span>
  );
  return (
    <div className="flex flex-col gap-1" data-role="activity">
      {rows.length ? (
        <button
          type="button"
          aria-expanded={open}
          className="flex items-center gap-1.5 self-start rounded-md py-0.5 pr-1 text-left text-nb-muted transition-colors hover:text-nb-fg"
          onClick={() => setOpen(o => !o)}>
          {status}
          <ChevronIcon size={14} className={`transition-transform ${open ? 'rotate-90' : ''}`} />
        </button>
      ) : (
        <div className="flex items-center gap-1.5 py-0.5 text-nb-muted">{status}</div>
      )}
      {rows.length ? <RowList rows={rows} /> : null}
    </div>
  );
}

/** The expanded row list of an activity block, also used between a reply's text and the next one. */
export function RowList({ rows }: { rows: ToolRow[] }) {
  return (
    <ul className="flex flex-col gap-0.5 rounded-xl border border-nb-border bg-nb-bg px-2.5 py-1.5 text-xs shadow-sm">
      {rows.map(row => (
        <Row key={row.toolCallId} row={row} />
      ))}
    </ul>
  );
}

function Row({ row }: { row: ToolRow }) {
  const [open, setOpen] = useState(false);
  const line = activityLine(row);
  const status = STATUS[row.status];
  const result = row.result as { receipt?: unknown; error?: { hint?: string } } | undefined;
  const delegated = row.tool === 'subagent' || row.tool === 'task';
  const now = useNow(
    delegated &&
      !!row.child &&
      row.child.finishedAt === undefined &&
      (row.status === 'running' || row.status === 'waiting'),
  );
  return (
    <li className="flex flex-col">
      <button
        type="button"
        aria-expanded={open}
        className="flex items-start gap-1.5 rounded-md px-1 py-0.5 text-left hover:bg-nb-surface"
        onClick={() => setOpen(o => !o)}>
        <span aria-hidden className={`w-3 shrink-0 text-center font-semibold ${TONES[row.status]}`}>
          {ICONS[row.status]}
        </span>
        {delegated ? (
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 gap-y-0.5" data-role="child-header">
            <span>SubAgent</span>
            {' · '}
            <span className="rounded-full bg-nb-surface px-1.5 text-[10px] text-nb-muted">
              {(!row.child || row.child.phase === 'preparing' || row.child.phase === 'starting') && row.status === 'running'
                ? t('activity.childPreparing')
                : t(status ?? 'act.done')}
            </span>
            {row.child?.targetKind ? (
              <>
                {' · '}
                <span>{row.child.targetKind === 'opencode-v1' ? "OpenCode V1" : "OpenCode V2"}</span>
              </>
            ) : null}
            {row.child?.startedAt !== undefined ? (
              <>
                {' · '}
                <span className="tabular-nums text-nb-muted" data-role="child-metrics">
                  {`${row.child.toolCalls ?? 0} toolcalls · ${elapsed((row.child.finishedAt ?? now) - row.child.startedAt)}`}
                </span>
              </>
            ) : null}
          </span>
        ) : (
          <span className="min-w-0 flex-1 break-words">
            {line.label}
            {[...(status ? [t(status)] : []), ...line.tags].map(tag => (
              <span key={tag} className="ml-1 rounded-full bg-nb-surface px-1.5 text-[10px] text-nb-muted">
                {tag}
              </span>
            ))}
          </span>
        )}
      </button>
      {row.thumbnail ? (
        <img
          src={row.thumbnail}
          alt={t('act.thumbnail')}
          className="ml-5 mt-0.5 h-16 w-auto self-start rounded-md border border-nb-border"
        />
      ) : null}
      {!delegated &&
        line.details.map(d => (
          <span key={d} className="ml-5 text-[11px] text-nb-muted">
            {d}
          </span>
        ))}
      {open && delegated ? (
        <div className="ml-5 flex flex-col gap-2 py-1" data-role="child-messages">
          {!row.child?.messages.length ? (
            <span className="text-nb-muted">
              {row.status === 'waiting'
                ? t('activity.waiting')
                : row.status === 'running'
                  ? !row.child || row.child.phase === 'preparing' || row.child.phase === 'starting'
                    ? t('activity.childPreparing')
                    : t('activity.childAwaitingMessages')
                  : t('activity.childNoMessages')}
            </span>
          ) : null}
          {row.child?.messages.map(message => {
            if (message.type === 'reasoning')
              return (
                <details key={message.id} data-role="child-reasoning" className="text-nb-muted">
                  <summary>{t('panel.thinking')}</summary>
                  <Markdown text={message.text} />
                </details>
              );
            if (message.type === 'tool')
              return (
                <div
                  key={message.id}
                  data-role="child-tool"
                  data-status={message.status}
                  className="flex flex-wrap gap-1 text-nb-muted">
                  <span>{message.tool}</span>
                  <span>
                    {message.status === 'preparing'
                      ? t('activity.childPreparing')
                      : t(
                          message.status === 'done'
                            ? 'act.done'
                            : message.status === 'failed'
                              ? 'act.failed'
                              : message.status === 'skipped'
                                ? 'act.skipped'
                                : 'act.running',
                        )}
                  </span>
                  {message.title ? <span>{message.title}</span> : null}
                  {message.startedAt !== undefined ? (
                    <span>{elapsed((message.finishedAt ?? now) - message.startedAt)}</span>
                  ) : null}
                </div>
              );
            const role = message.role === 'user' ? 'user' : 'assistant';
            return (
              <div
                key={message.id}
                data-child-role={role}
                className={`max-w-[90%] break-words rounded-2xl px-3 py-2 ${role === 'user' ? 'self-end bg-nb-surface' : 'self-start border border-nb-border bg-nb-bg'}`}>
                <div className="mb-1 text-[10px] font-semibold text-nb-muted">
                  {t(role === 'user' ? 'activity.childUser' : 'activity.childAssistant')}
                </div>
                <Markdown text={message.text} />
              </div>
            );
          })}
          {row.child?.truncated ? <span>{t('activity.childTruncated')}</span> : null}
          {row.child?.error ? <span className="text-red-600">{row.child.error}</span> : null}
        </div>
      ) : null}
      {open && !delegated ? (
        <div className="ml-5 flex flex-col gap-1 py-1">
          {row.args !== undefined ? <Detail title={t('act.arguments')} value={maskArgs(row.args)} /> : null}
          {row.output ? <Detail title={t('act.output')} value={row.output} /> : null}
          {result?.receipt ? <Detail title={t('act.result')} value={result.receipt} /> : null}
          {result?.error?.hint ? <Detail title={t('act.hint')} value={result.error.hint} /> : null}
        </div>
      ) : null}
    </li>
  );
}

function Detail({ title, value }: { title: string; value: unknown }) {
  return (
    <div>
      <span className="text-nb-muted">{title}</span>
      <pre className="whitespace-pre-wrap break-words rounded-md bg-nb-surface p-1.5 font-mono text-[11px]">
        {typeof value === 'string' ? value : JSON.stringify(value, null, 1)}
      </pre>
    </div>
  );
}
