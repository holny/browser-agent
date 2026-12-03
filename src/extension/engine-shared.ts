// Shared turn-stream base for the two external engines: the streaming state machine lives here; each engine
// translates its own service events into calls on this class, so the panel sees one event shape no matter which
// engine answers - the same shape the built-in loop writes. The stream's id is the stored entry's id, the entry
// carries the reasoning, text and tool-call parts, and the tool results follow as their own entries, so the panel's
// activity rows, their output and the reasoning fold all render from one pipeline.
import type { LoopEnd } from '@src/agent/loop';
import type { RunWriter } from '@src/agent/records';
import { assistantDisplay } from '@src/agent/display';
import { ZERO_USAGE } from '@src/store/types';
import type { MessageMeta, MessagePart } from '@src/store/types';
import type { ChildDisplay, PanelEventBody, ToolRow } from '@src/ui/protocol';

/** Deps a stream needs from its engine: the panel emitter, the branch writer and the in-flight write set. */
export interface TurnStreamDeps {
  emit: (event: PanelEventBody) => void;
  writer: RunWriter;
  inflight: Set<Promise<unknown>>;
  /** Stamped on streaming updates so the panel knows which brain is answering. */
  agentId?: string;
}

export type ToolStatus = 'running' | 'done' | 'failed';

interface Call {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

/** One assistant message as it streams: its parts accumulate here, then land as one entry. */
interface Slot {
  /** The panel stream's id and the stored entry's id - one and the same, so message_end clears the stream. */
  id: string;
  text: string;
  reasoning: string;
  calls: Call[];
  /** Results seen before the entry landed, written after it so the branch order matches the built-in's. */
  results: Array<Call & { text: string; isError: boolean; ok: boolean }>;
  children: Map<string, ChildDisplay>;
  started: boolean;
  /** The entry is on disk; later part changes rewrite it in place. */
  written: boolean;
  dirty: boolean;
  /** The engine's per-message statistics, stamped into the entry's meta when it lands. */
  meta: MessageMeta;
  openedAt: number;
  /** Engines that stream after their prompt fired note when it did, for the TTFT. */
  promptedAt?: number;
  firstDeltaAt?: number;
}

/**
 * One assistant turn as seen by the panel: per-message streaming (the stream's id is the entry's), tool rows with
 * their output, and the storage writes - the assistant entry once its parts are complete, then its queued tool
 * results, then the final row states re-emitted so the panel settles without a reload.
 */
export class TurnStream {
  turns = 0;
  private readonly deps: TurnStreamDeps;
  private slot: Slot | null = null;
  private finished = false;
  /** 落库写链：槽与槽之间按序提交，防止下一条消息先落库打乱分支顺序。 */
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(deps: TurnStreamDeps) {
    this.deps = deps;
  }

  /** The run's turn counter: what LoopEnd reports and the cap is checked against. */
  get count(): number {
    return this.turns;
  }

  /** The streaming message's id, empty before the first one opens. */
  get currentId(): string {
    return this.slot?.id ?? '';
  }

  /** Whether the streaming message has content worth storing. */
  get hasContent(): boolean {
    const slot = this.slot;
    return !!slot && (!!slot.text || !!slot.reasoning || slot.calls.length > 0);
  }

  /** Counts a model call and opens the panel's turn (engines call this where their step begins). */
  turnStart(): void {
    this.turns += 1;
    this.deps.emit({ type: 'turn_start', turn: this.turns });
  }

  /**
   * Opens the streaming message under the entry id it will be stored under. Any previous message lands first, so the
   * panel never shows a message twice. Idempotent for the id already open.
   */
  messageStart(id: string): void {
    if (this.finished || !id) return;
    if (this.slot?.id === id) return;
    this.writeSlot();
    this.slot = {
      id,
      text: '',
      reasoning: '',
      calls: [],
      results: [],
      children: new Map(),
      started: false,
      written: false,
      dirty: false,
      meta: {},
      openedAt: Date.now(),
    };
    this.open();
  }

  private open(): void {
    const slot = this.slot;
    if (!slot || slot.started) return;
    slot.started = true;
    this.deps.emit({
      type: 'message_start',
      id: slot.id,
      ...(this.deps.agentId ? { agentId: this.deps.agentId } : {}),
    });
  }

  /** Appends a text delta to the open message and streams the result. */
  appendDelta(delta: string): void {
    const slot = this.slot;
    if (!slot || !delta) return;
    slot.text += delta;
    this.stream();
  }

  /** Overwrites the open message's text with a full snapshot and streams it. */
  setBuffered(text: string): void {
    const slot = this.slot;
    if (!slot || text === slot.text) return;
    slot.text = text;
    this.stream();
  }

  /** Overwrites the open message's thinking with a full snapshot and streams it. */
  setReasoning(text: string): void {
    const slot = this.slot;
    if (!slot || text === slot.reasoning) return;
    slot.reasoning = text;
    this.stream();
  }

  /** Appends a thinking delta and streams the result. */
  appendReasoningDelta(delta: string): void {
    const slot = this.slot;
    if (!slot || !delta) return;
    slot.reasoning += delta;
    this.stream();
  }

  private stream(): void {
    const slot = this.slot;
    if (!slot) return;
    slot.firstDeltaAt ??= Date.now();
    this.deps.emit({
      type: 'message_update',
      id: slot.id,
      text: slot.text,
      ...(slot.reasoning ? { reasoning: slot.reasoning } : {}),
      ...(this.deps.agentId ? { agentId: this.deps.agentId } : {}),
    });
  }

  /** Opens a tool row and records the call part; the engine hands args over as they arrive. */
  toolStart(callId: string, name: string): void {
    const slot = this.slot;
    if (!slot || !callId || slot.calls.some(c => c.toolCallId === callId)) return;
    slot.calls.push({ toolCallId: callId, toolName: name, input: {} });
    slot.dirty = true;
    this.rowEvent('tool_execution_start', callId, {});
  }

  /** Records the call's parsed arguments (both engines' events carry the input as a record). */
  toolCalled(callId: string, args: Record<string, unknown> | undefined): void {
    const slot = this.slot;
    const call = slot?.calls.find(c => c.toolCallId === callId);
    if (!slot || !call || !args) return;
    call.input = args;
    slot.dirty = true;
    this.rowEvent('tool_execution_update', callId, { args });
  }

  /** Closes a tool row with its output; the result entry waits for the message's entry to land first. */
  toolEnd(callId: string, ok: boolean, output: string): void {
    const slot = this.slot;
    const call = slot?.calls.find(c => c.toolCallId === callId);
    if (!slot || !call) return;
    const child = slot.children.get(callId);
    if (child && child.finishedAt === undefined) slot.children.set(callId, { ...child, finishedAt: Date.now() });
    slot.results.push({ ...call, text: output, isError: !ok, ok });
    this.deps.emit({
      type: 'tool_execution_end',
      messageId: slot.id,
      row: {
        toolCallId: callId,
        tool: call.toolName,
        args: call.input,
        status: ok ? 'done' : 'failed',
        ...(output ? { output } : {}),
        ...(slot.children.has(callId) ? { child: slot.children.get(callId) } : {}),
      },
    });
  }

  /**
   * A tool's live side output - a subagent's streaming text, its own tools - shown in the row while it runs. The
   * engine throttles; the row settles from the tool's result entry once the message lands.
   */
  childMessages(callId: string, child: ChildDisplay): void {
    const slot = this.slot;
    const call = slot?.calls.find(c => c.toolCallId === callId);
    if (!slot || !call || slot.results.some(result => result.toolCallId === callId)) return;
    slot.children.set(callId, child);
    this.deps.emit({
      type: 'tool_execution_update',
      messageId: slot.id,
      row: { toolCallId: callId, tool: call.toolName, args: call.input, status: 'running', child },
    });
  }

  /** Stores the open message's entry (once its parts are complete), then its queued results. Engine-agnostic. */
  finalize(): void {
    this.writeSlot();
  }

  /** Stores everything still open when the run's source says the turn is over. Idempotent. */
  finishAll(): void {
    if (this.finished) return;
    this.finished = true;
    for (const callId of this.slot?.children.keys() ?? []) {
      if (!this.slot?.results.some(result => result.toolCallId === callId))
        this.toolEnd(callId, false, 'The parent run ended before the child tool returned.');
    }
    this.writeSlot();
  }

  /** Stamps the open slot's statistics (usage, timings); the entry's meta carries them for the panel. */
  setMeta(meta: MessageMeta): void {
    const slot = this.slot;
    if (!slot) return;
    slot.meta = { ...slot.meta, ...meta };
  }

  /** The engine sent the prompt: the TTFT measures from here to the slot's first delta. */
  markPrompted(): void {
    const slot = this.slot;
    if (slot && !slot.promptedAt) slot.promptedAt = Date.now();
  }

  private writeSlot(): void {
    const slot = this.slot;
    if (!slot) return;
    if (slot.written && !slot.dirty) {
      this.slot = null;
      return;
    }
    const parts: MessagePart[] = [];
    if (slot.reasoning) parts.push({ type: 'reasoning', text: slot.reasoning });
    if (slot.text) parts.push({ type: 'text', text: slot.text });
    for (const call of slot.calls)
      parts.push({ type: 'tool-call', toolCallId: call.toolCallId, toolName: call.toolName, input: call.input });
    if (!parts.length) {
      this.slot = null;
      return;
    }
    const results = slot.results;
    slot.results = [];
    const meta: MessageMeta = { ...slot.meta };
    if (!meta.durationMs) meta.durationMs = Date.now() - slot.openedAt;
    if (!meta.ttftMs && slot.firstDeltaAt && slot.promptedAt) meta.ttftMs = slot.firstDeltaAt - slot.promptedAt;
    if (meta.usage?.output && meta.durationMs && !meta.tps)
      meta.tps = Math.round((meta.usage.output / (meta.durationMs / 1000)) * 10) / 10;
    const message = { role: 'assistant' as const, parts };
    const write = this.writeChain.then(async () => {
      const entry = await (slot.written
        ? this.deps.writer.updateMessage(slot.id, message)
        : this.deps.writer.message(message, { id: slot.id, ...(Object.keys(meta).length ? { meta } : {}) }));
      slot.written = true;
      slot.dirty = false;
      this.deps.emit({ type: 'message_end', entry: assistantDisplay(entry) });
      // The result entries follow the message (the branch order the built-in writes), then the rows re-state their
      // final status so the panel settles without waiting for events the live stream already dropped.
      for (const result of results) {
        const child = slot.children.get(result.toolCallId);
        await this.deps.writer.toolResult(
          result.toolCallId,
          result.toolName,
          result.text,
          result.isError,
          child ? { child } : undefined,
        );
        this.deps.emit({
          type: 'tool_execution_end',
          messageId: slot.id,
          row: {
            toolCallId: result.toolCallId,
            tool: result.toolName,
            args: result.input,
            status: result.ok ? 'done' : 'failed',
            ...(result.text ? { output: result.text } : {}),
            ...(child ? { child } : {}),
          },
        });
      }
    });
    this.writeChain = write;
    this.deps.inflight.add(write);
    void write.finally(() => this.deps.inflight.delete(write));
    this.slot = null;
  }

  private rowEvent(
    type: 'tool_execution_start' | 'tool_execution_update' | 'tool_execution_end',
    callId: string,
    patch: Partial<ToolRow>,
  ): void {
    const slot = this.slot;
    const call = slot?.calls.find(c => c.toolCallId === callId);
    if (!slot || !call) return;
    this.deps.emit({
      type,
      messageId: slot.id,
      row: {
        toolCallId: call.toolCallId,
        tool: call.toolName,
        args: call.input,
        status: 'running',
        ...patch,
      },
    });
  }

  /** Convenience: a successful LoopEnd for the run. */
  static success(turns: number): { end: LoopEnd } {
    return { end: { status: 'done', outcome: 'success', usage: ZERO_USAGE, turns } };
  }

  /** Convenience: a failed LoopEnd with a reason. */
  static failed(turns: number, reason: string): { end: LoopEnd } {
    return {
      end: { status: 'failed', outcome: 'failed', reason, cause: 'provider', usage: ZERO_USAGE, turns },
    };
  }

  /** Convenience: a stopped LoopEnd (user stop). */
  static stopped(turns: number): { end: LoopEnd } {
    return { end: { status: 'stopped', usage: ZERO_USAGE, turns } };
  }
}
