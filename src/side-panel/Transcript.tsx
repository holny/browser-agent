// The transcript: the user's messages, answers as sanitised Markdown, notices. The replies of one run share one
// activity block. Under a user's message, on hover: its time, Copy, Edit and Restart from here. Under an answer,
// always: Copy and its time. Retry after an error. A new turn keeps the question in view; auto-scroll resumes only at
// the bottom, with a jump-to-latest arrow otherwise.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { AttachmentRef, DisplayEntry } from '@src/ui/protocol';
import { runRows } from '@src/ui/protocol';
import { AttachmentChips } from './Composer';
import { t, useLanguage } from '@src/ui/i18n';
import { agentsStorage } from '@src/store/settings';
import type { MessageKey } from '@src/ui/i18n';
import en from '@src/ui/locales/en.json';
import { ChevronIcon } from '@src/ui/icons';
import { Markdown } from './Markdown';
import { Activity, phaseOf, RowList } from './Activity';
import { messageTime, messageTimeFull } from './message-time';
import { formatStats } from './stats';
import { ArrowDownIcon, CheckIcon, CopyIcon, FileIcon, PencilIcon, RestartIcon } from '@src/ui/icons';
import { useGrantedPermissions } from '@src/ui/optional-permissions';

export interface MessageActions {
  /** False while a run works: Edit, Restart and Retry wait for it. */
  idle: boolean;
  edit(entryId: string, text: string): void;
  /** Runs the conversation again from a user's message, as a new branch. */
  restart(entryId: string): void;
  retry(): void;
}

type AssistantEntry = Extract<DisplayEntry, { kind: 'assistant' }>;
type Opened = { messageId: string };
/** 流式期间的思考折叠块：只有思考在流（正文未开始）时默认展开，正文接棒后自动收起；用户可手动切换。 */
function StreamingReasoning({
  reasoning,
  answerStarted,
  agentName,
}: {
  reasoning?: string;
  answerStarted: boolean;
  agentName?: string;
}) {
  const [open, setOpen] = useState(false);
  const liveThinking = !!reasoning && !answerStarted;
  useEffect(() => {
    if (liveThinking) setOpen(true);
    else if (answerStarted) setOpen(false);
  }, [liveThinking, answerStarted]);
  if (!reasoning) return null;
  return (
    <details
      open={open}
      onToggle={e => setOpen((e.target as HTMLDetailsElement).open)}
      className="group -ml-1 rounded-lg border border-nb-border/60 bg-nb-bg/60 text-nb-muted">
      <summary className="cursor-pointer select-none list-none px-3 py-1.5 text-xs hover:text-nb-fg">
        <ChevronIcon className="mr-1 inline size-3 transition-transform group-open:rotate-90" />
        {agentName ? `${t('transcript.reasoning')} · ${agentName}` : t('transcript.reasoning')}
      </summary>
      <div className="whitespace-pre-wrap px-3 pb-2 text-xs italic leading-relaxed opacity-80">{reasoning}</div>
    </details>
  );
}

/** agentId → 显示名（'builtin' → 内置智能体；未知的原样返回）。同步读智能体列表的缓存。 */
function agentNameOf(agentId: string | undefined): string | undefined {
  if (!agentId) return undefined;
  if (agentId === 'builtin') return t('agent.builtinName');
  const snapshot = agentsStorage.getSnapshot() as Array<{ id: string; name: string }> | null;
  return snapshot?.find(a => a.id === agentId)?.name ?? agentId;
}

type RunItem = { kind: 'run'; id: string; replies: AssistantEntry[]; opened?: Opened; start: number };
type Item = Exclude<DisplayEntry, AssistantEntry> | RunItem;

export function turnCopies(
  entries: DisplayEntry[],
  streaming: { id: string; text: string } | null,
): Map<string, string> {
  const copies = new Map<string, string>();
  let last: string | undefined;
  let texts: string[] = [];
  const flush = () => {
    if (last && texts.length) copies.set(last, texts.join('\n\n'));
    last = undefined;
    texts = [];
  };
  for (const entry of entries) {
    if (entry.kind === 'user') {
      flush();
      continue;
    }
    last = entry.id;
    if (entry.kind === 'assistant') {
      const text = streaming?.id === entry.id ? streaming.text : entry.text;
      if (text) texts.push(text);
    }
  }
  flush();
  return copies;
}

/** When the run that wrote a reply began; a reply stored without it, from when its model call began. */
function runStart(e: AssistantEntry): number {
  return e.runStartedAt ? Date.parse(e.runStartedAt) : Date.parse(e.at) - (e.durationMs ?? 0);
}

/**
 * Consecutive replies form one run: one activity block, then the answers. The page the loop read when the run began,
 * attached to the user's message before it, is the run's first step. A run's time starts when it began, or at the
 * message or reply above it when that came later (a message sent while it worked, a file saved between replies).
 * `floor` is the time of the last message or reply, where the next run's time starts at the latest.
 */
function group(entries: DisplayEntry[]): { items: Item[]; floor: number } {
  const items: Item[] = [];
  let opened: Opened | undefined;
  let floor = 0;
  for (const e of entries) {
    const last = items.at(-1);
    if (e.kind === 'assistant') {
      if (last?.kind === 'run') last.replies.push(e);
      else {
        items.push({
          kind: 'run',
          id: e.id,
          replies: [e],
          start: Math.max(floor, runStart(e)),
          ...(opened ? { opened } : {}),
        });
        opened = undefined;
      }
    } else {
      if (e.kind === 'user') opened = e.opened ? { messageId: e.id } : undefined;
      items.push(e);
    }
    if (e.kind === 'assistant' || e.kind === 'user') floor = Math.max(floor, Date.parse(e.at) || 0);
  }
  return { items, floor };
}

export function Transcript({
  entries,
  streaming,
  live,
  footer,
  actions,
}: {
  entries: DisplayEntry[];
  streaming: { id: string; text: string; reasoning?: string; agentId?: string } | null;
  /** Set while the run works: when it began, and whether it waits for the user's answer. */
  live?: { startedAt?: string; waiting: boolean };
  footer?: ReactNode;
  actions?: MessageActions;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const lastUser = [...entries].reverse().find(e => e.kind === 'user')?.id;

  // A new question scrolls to the bottom, so it is in view while the answer streams.
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastUser]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom) el.scrollTop = el.scrollHeight;
  });

  const now = useMinute();
  const byId = new Map(entries.filter((e): e is AssistantEntry => e.kind === 'assistant').map(e => [e.id, e]));
  const summaries = new Map<string, AssistantEntry>();
  for (const entry of entries) {
    if (entry.kind !== 'assistant' || !entry.summaryOf || !entry.text) continue;
    const origin = byId.get(entry.summaryOf);
    if (origin?.tools.some(tool => tool.tool === 'done')) summaries.set(origin.id, entry);
  }
  const displayed = entries.map(entry => {
    if (entry.kind !== 'assistant') return entry;
    const origin =
      entry.summaryOf && summaries.get(entry.summaryOf)?.id === entry.id ? byId.get(entry.summaryOf) : undefined;
    if (origin)
      return {
        ...entry,
        model: origin.model,
        usage: origin.usage,
        durationMs: origin.durationMs,
        ttftMs: origin.ttftMs,
        tps: origin.tps,
        cacheRate: origin.cacheRate,
      };
    if (summaries.has(entry.id))
      return {
        ...entry,
        model: undefined,
        usage: undefined,
        durationMs: undefined,
        ttftMs: undefined,
        tps: undefined,
        cacheRate: undefined,
      };
    return entry;
  });
  const { items, floor } = group(displayed);
  const copies = turnCopies(entries, streaming);
  const lastItem = items.at(-1);
  const pending = streaming && !entries.some(e => e.id === streaming.id) ? streaming : null;
  // The working run's block is the last one; before its first reply, its status line stands alone.
  const working = !!live || !!streaming;
  const liveRun = working && lastItem?.kind === 'run' ? lastItem : undefined;
  // Every block after the last user message belongs to the working run, also one a saved file split off: none of them
  // shows its answer's line until the run stops.
  const settledBefore = working ? items.findLastIndex(i => i.kind === 'user') + 1 : items.length;
  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scroller}
        className="h-full overflow-y-auto p-4"
        onScroll={e => {
          const el = e.currentTarget;
          setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
        }}>
        <ol className="flex flex-col gap-6" aria-label={t('panel.transcript')} data-role="transcript">
          {items.map((item, i) => (
            <li key={item.id}>
              <ItemView
                item={item}
                now={now}
                streaming={streaming}
                live={item === liveRun ? { waiting: !!live?.waiting } : undefined}
                settled={i < settledBefore}
                actions={actions}
                retry={item === lastItem && item.kind === 'notice' && item.tone === 'error'}
              />
              {i < settledBefore &&
              !(streaming && item.kind === 'run' && item.replies.some(r => r.id === streaming.id)) &&
              copies.has(item.kind === 'run' ? item.replies.at(-1)!.id : item.id) ? (
                <div className="-ml-1 flex items-center gap-0.5">
                  <CopyButton text={copies.get(item.kind === 'run' ? item.replies.at(-1)!.id : item.id)!} />
                </div>
              ) : null}
            </li>
          ))}
          {working && !liveRun ? (
            <li className="text-sm">
              <Activity
                rows={[]}
                phase={live?.waiting ? 'waiting' : 'thinking'}
                start={Math.max(floor, live?.startedAt ? Date.parse(live.startedAt) : 0) || Date.now()}
              />
            </li>
          ) : null}
          {pending ? (
            <li>
              <div className="flex flex-col gap-2 text-sm" data-role="assistant">
                <StreamingReasoning
                  reasoning={pending.reasoning}
                  answerStarted={!!pending.text}
                  agentName={agentNameOf(pending.agentId)}
                />
                {pending.text ? (
                  <div className="nb-answer">
                    <Markdown text={pending.text} />
                  </div>
                ) : null}
              </div>
            </li>
          ) : null}
        </ol>
        {footer}
      </div>
      {!atBottom ? (
        <button
          type="button"
          aria-label={t('panel.jumpToLatest')}
          title={t('panel.jumpToLatest')}
          className="absolute bottom-3 left-1/2 flex size-8 -translate-x-1/2 items-center justify-center rounded-full border border-nb-border bg-nb-bg text-nb-muted shadow-pop transition-colors hover:bg-nb-surface hover:text-nb-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent"
          onClick={() => {
            const el = scroller.current;
            if (el) el.scrollTop = el.scrollHeight;
          }}>
          <ArrowDownIcon size={16} />
        </button>
      ) : null}
    </div>
  );
}

const action =
  'rounded-md px-1.5 py-0.5 text-[11px] text-nb-muted transition-colors hover:bg-nb-surface hover:text-nb-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent';
const iconAction =
  'flex size-6 items-center justify-center rounded-md text-nb-muted transition-colors hover:bg-nb-surface hover:text-nb-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent';

/** The current time, every 30 seconds, for the times under the messages. */
function useMinute(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** A message's time: short under it, in full as the tooltip. */
function Time({ at, now }: { at: string; now: number }) {
  const language = useLanguage();
  const ms = Date.parse(at);
  if (!ms) return null;
  return (
    <time dateTime={at} title={messageTimeFull(ms, language)} className="px-1 text-xs text-nb-muted">
      {messageTime(ms, now, language)}
    </time>
  );
}

/** Copy as an icon, with a check for a moment once copied. */
function CopyButton({ text }: { text: string }) {
  // When it last copied, so a second copy shows the check for its own 1.5 s.
  const [copiedAt, setCopiedAt] = useState(0);
  const copied = copiedAt > 0;
  useEffect(() => {
    if (!copiedAt) return;
    const timer = setTimeout(() => setCopiedAt(0), 1500);
    return () => clearTimeout(timer);
  }, [copiedAt]);
  const label = copied ? t('msg.copied') : t('msg.copy');
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={iconAction}
      onClick={() =>
        void navigator.clipboard
          ?.writeText(text)
          .then(() => setCopiedAt(Date.now()))
          .catch(() => undefined)
      }>
      {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
    </button>
  );
}

function ItemView({
  item,
  now,
  streaming,
  live,
  settled,
  actions,
  retry,
}: {
  item: Item;
  now: number;
  streaming: { id: string; text: string; reasoning?: string; agentId?: string } | null;
  live?: { waiting: boolean };
  /** The run this block belongs to has stopped. */
  settled: boolean;
  actions?: MessageActions;
  retry: boolean;
}) {
  if (item.kind === 'user')
    return (
      <UserMessage
        id={item.id}
        text={item.text}
        attachments={item.attachments}
        quotes={item.quotes}
        at={item.at}
        now={now}
        actions={actions}
      />
    );
  if (item.kind === 'notice') {
    const tone =
      item.tone === 'error'
        ? 'text-red-700 dark:text-red-300'
        : item.tone === 'warn'
          ? 'text-amber-700 dark:text-amber-300'
          : 'text-nb-muted';
    return (
      <p className={`text-xs ${tone}`}>
        {noticeText(item.text)}
        {retry && actions?.idle ? (
          <button type="button" className={`${action} ml-2 underline`} onClick={() => actions.retry()}>
            {t('msg.retry')}
          </button>
        ) : null}
      </p>
    );
  }
  if (item.kind === 'download') return <SavedFile name={item.name} downloadId={item.downloadId} bytes={item.bytes} />;
  return <RunView item={item} now={now} streaming={streaming} live={live} settled={settled} />;
}

/**
 * A notice is stored in English, as the worker wrote it; one that has a `notice.*` string in the catalogue is shown in
 * the panel's language.
 */
function noticeText(text: string): string {
  const key = NOTICE_KEYS.find(k => en[k] === text);
  return key ? t(key) : text;
}

const NOTICE_KEYS = (Object.keys(en) as MessageKey[]).filter(k => k.startsWith('notice.'));

/**
 * A file the agent saved: its name, Open and Show in folder. The two buttons need Chrome's downloads permissions; while
 * either is not allowed they are not shown, and they never ask for it.
 */
function SavedFile({ name, downloadId, bytes }: { name: string; downloadId: number; bytes: number }) {
  const granted = useGrantedPermissions();
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-nb-border bg-nb-bg px-2.5 py-1.5 text-xs shadow-sm">
      <FileIcon size={14} className="text-nb-link" />
      <span>{t('download.saved', { name })}</span>
      <span className="text-nb-muted">{bytes.toLocaleString()} B</span>
      {granted?.['downloads.open'] && granted.downloads ? (
        <>
          <button type="button" className={action} onClick={() => void chrome.downloads.open(downloadId)}>
            {t('download.open')}
          </button>
          <button type="button" className={action} onClick={() => chrome.downloads.show(downloadId)}>
            {t('download.show')}
          </button>
        </>
      ) : null}
    </div>
  );
}

function UserMessage({
  id,
  text,
  attachments,
  quotes,
  at,
  now,
  actions,
}: {
  id: string;
  text: string;
  attachments?: AttachmentRef[];
  quotes?: Array<{ text: string; url: string; title: string }>;
  at: string;
  now: number;
  actions?: MessageActions;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(text);
  if (editing) {
    return (
      <form
        className="ml-8 flex flex-col gap-1"
        onSubmit={e => {
          e.preventDefault();
          setEditing(false);
          if (value.trim() && value !== text) actions?.edit(id, value);
        }}>
        <textarea
          aria-label={t('msg.edit')}
          value={value}
          onChange={e => setValue(e.target.value)}
          rows={3}
          className="rounded-2xl border border-nb-border bg-nb-bg px-3.5 py-2 text-[15px] focus:border-nb-accent focus:outline-none focus:ring-2 focus:ring-nb-accent/25"
        />
        <div className="flex justify-end gap-1">
          <button type="button" className={action} onClick={() => setEditing(false)}>
            {t('common.cancel')}
          </button>
          <button type="submit" className={`${action} font-medium`}>
            {t('composer.send')}
          </button>
        </div>
      </form>
    );
  }
  return (
    <div className="group relative ml-8 flex flex-col items-end">
      <div
        className="flex max-w-full flex-col gap-1 whitespace-pre-wrap break-words rounded-2xl bg-nb-surface px-3.5 py-2 text-[15px] leading-normal"
        data-role="user">
        {(quotes ?? []).map((q, i) => (
          <blockquote key={i} className="border-l-2 border-nb-sky pl-2 text-xs">
            <span className="line-clamp-3 italic">“{q.text}”</span>
            <span className="block truncate text-nb-muted">{q.title || q.url}</span>
          </blockquote>
        ))}
        {text}
        <AttachmentChips files={(attachments ?? []).map(ref => ({ ref }))} />
      </div>
      {/* Over the gap below the message, shown on hover or while a button in it has focus; the buttons stay in place
          for the keyboard. */}
      <div className="absolute right-0 top-full z-10 flex items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        <Time at={at} now={now} />
        <CopyButton text={text} />
        {actions?.idle ? (
          <>
            <button
              type="button"
              aria-label={t('msg.edit')}
              title={t('msg.edit')}
              className={iconAction}
              onClick={() => {
                setValue(text);
                setEditing(true);
              }}>
              <PencilIcon size={14} />
            </button>
            <button
              type="button"
              aria-label={t('msg.restart')}
              title={t('msg.restart')}
              className={iconAction}
              onClick={() => actions.restart(id)}>
              <RestartIcon size={14} />
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}

function RunView({
  item,
  now,
  streaming,
  live,
  settled,
}: {
  item: RunItem;
  now: number;
  streaming: { id: string; text: string; reasoning?: string; agentId?: string } | null;
  live?: { waiting: boolean };
  settled: boolean;
}) {
  const { replies, opened, start } = item;
  const allRows = runRows(
    replies.flatMap(r => r.tools),
    opened,
  );
  const last = replies.at(-1)!;
  return (
    <div className="flex flex-col gap-2 text-sm" data-role="assistant">
      {/* 只留状态行；工具行回到各自回复的位置上，思考也是——一条回复一块：思考 → 正文 → 工具。 */}
      <Activity
        rows={[]}
        phase={live ? phaseOf(allRows, live.waiting) : undefined}
        start={start}
        end={Date.parse(last.at)}
      />
      {replies.map((r, i) => (
        <ReplyView key={r.id} reply={r} opened={i === 0 ? opened : undefined} streaming={streaming} />
      ))}
      {/* Model, tokens and cost stay in the conversation's record and are not shown for now. */}
      {settled && streaming?.id !== last.id ? (
        <div className="-ml-1 flex items-center gap-0.5">
          <Time at={last.at} now={now} />
        </div>
      ) : null}
    </div>
  );
}

/** One reply in the run's stream: its reasoning fold, its answer, then its tool rows, in the order they happened. */
function ReplyView({
  reply,
  opened,
  streaming,
}: {
  reply: AssistantEntry;
  opened?: Opened;
  streaming: { id: string; text: string; reasoning?: string; agentId?: string } | null;
}) {
  const rows = runRows(reply.tools, opened);
  const live = streaming?.id === reply.id;
  const answer = live ? (streaming?.text ?? '') : reply.text;
  const stats = formatStats(reply);
  if (!rows.length && !answer && !reply.reasoning && !live) return null;
  const statistics =
    !live && stats ? (
      <div className="-ml-1 text-[11px] tabular-nums text-nb-muted/80" data-role="message-stats">
        {stats}
      </div>
    ) : null;
  return (
    <div className="flex flex-col gap-2" data-message-id={reply.id}>
      {live ? (
        <StreamingReasoning
          reasoning={streaming?.reasoning ?? reply.reasoning}
          answerStarted={!!answer}
          agentName={agentNameOf(streaming?.agentId ?? reply.agentId)}
        />
      ) : reply.reasoning ? (
        <details className="group -ml-1 rounded-lg border border-nb-border/60 bg-nb-bg/60 text-nb-muted">
          <summary className="cursor-pointer select-none list-none px-3 py-1.5 text-xs hover:text-nb-fg">
            <ChevronIcon className="mr-1 inline size-3 transition-transform group-open:rotate-90" />
            {t('transcript.reasoning')}
          </summary>
          <div className="whitespace-pre-wrap px-3 pb-2 text-xs italic leading-relaxed opacity-80">
            {reply.reasoning}
          </div>
        </details>
      ) : null}
      {answer ? (
        <div className="nb-answer">
          <Markdown text={answer} />
        </div>
      ) : null}
      {answer ? statistics : null}
      {rows.length ? <RowList rows={rows} /> : null}
      {!answer ? statistics : null}
    </div>
  );
}
