import { ChildMessages } from './child-messages';
import type { ChildDisplay } from '@src/ui/protocol';

export interface SubagentMetrics {
  durationMs: number;
  tokens?: number;
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheRate?: number;
}

export interface SubagentProgress extends ChildDisplay {
  phase: 'starting' | 'thinking' | 'tool' | 'text' | 'waiting' | 'idle' | 'failed';
  detail?: string;
  sessionId: string;
  depth: number;
  tail: string;
  metrics: SubagentMetrics;
  truncated?: boolean;
}

type Usage = { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
const number = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

export class SubagentActivity {
  readonly #started: number;
  readonly #depths = new Map<string, number>();
  readonly #usage = new Map<string, Usage>();
  readonly #roles = new Map<string, string>();
  #usageComplete = true;
  #phase: SubagentProgress['phase'] = 'starting';
  #detail: string | undefined;
  #session: string;
  #tail = '';
  readonly #messages: ChildMessages;

  constructor(
    readonly rootSessionId: string,
    readonly clock: () => number = Date.now,
  ) {
    this.#started = clock();
    this.#messages = new ChildMessages(rootSessionId, clock);
    this.#session = rootSessionId;
    this.#depths.set(rootSessionId, 0);
  }

  prompt(text: string): void {
    this.#messages.prompt(text);
  }

  finish(): void {
    this.#messages.finish();
  }

  owns(sessionId: string): boolean {
    return this.#depths.has(sessionId);
  }

  register(sessionId: string, parentId: string): boolean {
    const depth = this.#depths.get(parentId);
    if (depth === undefined || depth >= 8 || this.#depths.size >= 100) return false;
    this.#depths.set(sessionId, depth + 1);
    return true;
  }

  waiting(waiting: boolean): void {
    this.#phase = waiting ? 'waiting' : 'starting';
  }

  receive(raw: Record<string, unknown>, kind: 'opencode-v1' | 'opencode-v2'): boolean {
    const event = kind === 'opencode-v1' ? record(raw.properties) : raw;
    const info = record(event.info);
    const part = record(event.part);
    const type = String(raw.type ?? '');
    const sessionId = String(event.sessionID ?? info.sessionID ?? part.sessionID ?? '');
    if (type === 'session.created') {
      return this.register(String(event.sessionID ?? info.id ?? ''), String(event.parentID ?? info.parentID ?? ''));
    }
    if (!this.owns(sessionId)) return false;
    this.#messages.receive(raw, kind);
    if (kind === 'opencode-v1') {
      const messageId = String(info.id ?? part.messageID ?? event.messageID ?? '');
      const key = `${sessionId}:${messageId}`;
      if (type === 'message.updated' && this.#roles.size < 200) this.#roles.set(key, String(info.role ?? ''));
      if ((type === 'message.part.updated' || type === 'message.part.delta') && this.#roles.get(key) !== 'assistant')
        return true;
    }
    this.#session = sessionId;
    if (type === 'session.reasoning.delta' || (type === 'message.part.updated' && part.type === 'reasoning')) {
      this.#phase = 'thinking';
      this.#detail = undefined;
    } else if (type === 'session.text.delta') {
      this.#phase = 'text';
      this.#detail = undefined;
      this.#tail = `${this.#tail}${typeof event.delta === 'string' ? event.delta : ''}`.slice(-2_000);
    } else if (type === 'session.text.ended' && typeof event.text === 'string') {
      this.#phase = 'text';
      this.#tail = event.text.slice(-2_000);
    } else if (type === 'session.tool.called' || (type === 'message.part.updated' && part.type === 'tool')) {
      this.#phase = 'tool';
      this.#detail = String(event.name ?? event.tool ?? part.tool ?? 'tool').slice(0, 100);
    } else if (type === 'message.part.updated' && part.type === 'text') {
      this.#phase = 'text';
      this.#tail = String(part.text ?? '').slice(-2_000);
    } else if (type === 'session.execution.failed' || type === 'session.error') {
      this.#phase = 'failed';
    } else if (type === 'session.execution.succeeded' || type === 'session.idle') {
      this.#phase = 'idle';
    }
    if (type === 'session.step.ended' || type === 'session.step.failed') {
      this.#recordUsage(`${sessionId}:${String(event.assistantMessageID ?? '')}`, event.tokens);
    } else if (type === 'message.updated' && info.role === 'assistant') {
      this.#recordUsage(`${sessionId}:${String(info.id ?? '')}`, info.tokens);
    }
    return true;
  }

  #recordUsage(key: string, raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    if (this.#usage.size >= 1_000 && !this.#usage.has(key)) {
      this.#usageComplete = false;
      return;
    }
    const value = record(raw);
    const cache = record(value.cache);
    this.#usage.set(key, {
      input: number(value.input),
      output: number(value.output),
      reasoning: number(value.reasoning),
      cacheRead: number(cache.read),
      cacheWrite: number(cache.write),
    });
  }

  snapshot(): SubagentProgress {
    const metrics: SubagentMetrics = { durationMs: Math.max(0, this.clock() - this.#started) };
    if (this.#usage.size && this.#usageComplete) {
      const total = [...this.#usage.values()].reduce(
        (a, b) => ({
          input: a.input + b.input,
          output: a.output + b.output,
          reasoning: a.reasoning + b.reasoning,
          cacheRead: a.cacheRead + b.cacheRead,
          cacheWrite: a.cacheWrite + b.cacheWrite,
        }),
        { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      );
      Object.assign(metrics, total, {
        tokens: total.input + total.output + total.reasoning + total.cacheRead + total.cacheWrite,
      });
      const prompt = total.input + total.cacheRead + total.cacheWrite;
      if (prompt > 0) metrics.cacheRate = total.cacheRead / prompt;
    }
    return {
      ...this.#messages.snapshot(),
      phase: this.#phase,
      ...(this.#detail ? { detail: this.#detail } : {}),
      sessionId: this.#session,
      depth: this.#depths.get(this.#session) ?? 0,
      tail: this.#tail,
      metrics,
    };
  }
}
