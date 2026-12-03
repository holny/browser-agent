import type { ChildDisplay, ChildMessage } from '@src/ui/protocol';

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
const string = (value: unknown): string => (typeof value === 'string' ? value : '');

export class ChildMessages {
  private readonly roles = new Map<string, string>();
  private readonly types = new Map<string, string>();
  private readonly parts = new Map<string, ChildMessage>();
  private readonly segments = new Map<string, string[]>();
  private truncated = false;
  private readonly calls = new Set<string>();
  private readonly startedAt: number;
  private finishedAt?: number;

  constructor(
    private readonly sessionId: string,
    private readonly clock: () => number = Date.now,
    private readonly targetKind?: ChildDisplay['targetKind'],
  ) {
    this.startedAt = clock();
  }

  finish(): void {
    this.finishedAt ??= this.clock();
    for (const part of this.parts.values()) {
      if (part.type === 'tool' && !part.finishedAt) {
        part.finishedAt = this.finishedAt;
        if (part.status === 'running' || part.status === 'preparing') part.status = 'skipped';
      }
    }
  }

  prompt(text: string): void {
    this.set(this.sessionId, 'submitted-prompt', 'prompt', text, false, 'user');
  }

  receive(raw: Record<string, unknown>, kind: 'opencode-v1' | 'opencode-v2'): boolean {
    const event = kind === 'opencode-v1' ? object(raw.properties) : raw;
    const part = object(event.part);
    const info = object(event.info);
    const session = string(event.sessionID) || string(part.sessionID) || string(info.sessionID);
    if (session !== this.sessionId) return false;
    const type = string(raw.type);
    if (
      type === 'session.execution.succeeded' ||
      type === 'session.execution.failed' ||
      type === 'session.execution.interrupted' ||
      type === 'session.idle' ||
      type === 'session.error'
    ) {
      this.finish();
      return true;
    }
    const call =
      kind === 'opencode-v1'
        ? type === 'message.part.updated' && part.type === 'tool'
          ? string(part.callID) || string(part.id)
          : ''
        : ['session.tool.input.started', 'session.tool.called', 'session.tool.success', 'session.tool.failed'].includes(
              type,
            )
          ? string(event.id)
          : '';
    if (call) {
      if (this.finishedAt !== undefined) return false;
      if (this.calls.size >= 10_000 && !this.calls.has(call)) {
        this.truncated = true;
        return true;
      }
      if (kind === 'opencode-v1' || type !== 'session.tool.input.started') this.calls.add(call);
      const key = `tool:${call}`;
      const existing = this.parts.get(key);
      if (!existing && this.parts.size >= 100) {
        this.truncated = true;
        return true;
      }
      const state = object(part.state);
      const rawStatus = kind === 'opencode-v1' ? string(state.status) : type.split('.').at(-1);
      const status =
        rawStatus === 'completed' || rawStatus === 'success'
          ? 'done'
          : rawStatus === 'error' || rawStatus === 'failed'
            ? 'failed'
            : rawStatus === 'pending' || type === 'session.tool.input.started'
              ? 'preparing'
              : 'running';
      const time = object(state.time);
      const startedAt = typeof time.start === 'number' ? time.start : (existing?.startedAt ?? this.clock());
      if (
        (existing?.status === 'done' || existing?.status === 'failed') &&
        (status === 'running' || status === 'preparing')
      )
        return true;
      const title = (status === 'failed' ? '' : string(state.title) || string(event.title) || existing?.title || '')
        .split('')
        .map(character => (character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 ? ' ' : character))
        .join('')
        .slice(0, 160);
      this.parts.set(key, {
        id: key,
        sessionId: session,
        role: 'assistant',
        type: 'tool',
        text: '',
        tool: string(part.tool) || string(event.name) || existing?.tool || 'tool',
        status,
        ...(title ? { title } : {}),
        startedAt,
        ...(status === 'done' || status === 'failed'
          ? { finishedAt: typeof time.end === 'number' ? time.end : this.clock() }
          : {}),
      });
      return true;
    }
    if (kind === 'opencode-v1') {
      const message = string(info.id) || string(part.messageID) || string(event.messageID);
      const partId = string(part.id) || string(event.partID);
      if (type === 'message.updated' && message && this.roles.size < 200) this.roles.set(message, string(info.role));
      if (type === 'message.part.updated' && partId && this.types.size < 200) this.types.set(partId, string(part.type));
      const partType = this.types.get(partId);
      if (this.roles.get(message) !== 'assistant' || !partId || (partType !== 'text' && partType !== 'reasoning'))
        return false;
      if (type === 'message.part.updated')
        return this.set(session, message, partId, string(part.text), false, 'assistant', partType);
      if (type === 'message.part.delta' && event.field === 'text')
        return this.set(session, message, partId, string(event.delta), true, 'assistant', partType);
      return false;
    }
    const message = string(event.assistantMessageID) || 'current';
    const partId = string(event.partID) || 'text';
    if (type === 'session.reasoning.delta')
      return this.set(
        session,
        message,
        string(event.partID) || 'reasoning',
        string(event.delta),
        true,
        'assistant',
        'reasoning',
      );
    if (type === 'session.reasoning.ended' && typeof event.text === 'string')
      return this.set(
        session,
        message,
        string(event.partID) || 'reasoning',
        event.text,
        false,
        'assistant',
        'reasoning',
      );
    if (type === 'session.text.delta') return this.set(session, message, partId, string(event.delta), true);
    if (type === 'session.text.ended' && typeof event.text === 'string')
      return this.set(session, message, partId, event.text, false);
    return false;
  }

  private set(
    session: string,
    message: string,
    partId: string,
    value: string,
    append: boolean,
    role: 'user' | 'assistant' = 'assistant',
    type: 'text' | 'reasoning' = 'text',
  ): boolean {
    const source = JSON.stringify([session, role, message, partId]);
    const segments = this.segments.get(source) ?? [];
    let key = segments.at(-1) ?? source;
    if (append && segments.length && [...this.parts.keys()].at(-1) !== key) key = `${source}:${segments.length}`;
    if (!append && segments.length > 1) {
      const prefix = segments
        .slice(0, -1)
        .map(id => this.parts.get(id)?.text ?? '')
        .join('');
      if (value.startsWith(prefix)) value = value.slice(prefix.length);
      else
        for (const id of segments.slice(0, -1)) {
          const part = this.parts.get(id);
          if (part) part.text = '';
        }
    }
    const existing = this.parts.get(key);
    if (!existing && this.parts.size >= 100) {
      this.truncated = true;
      return true;
    }
    if (!segments.includes(key)) {
      segments.push(key);
      this.segments.set(source, segments);
    }
    const other =
      [...this.parts.values()].reduce((sum, part) => sum + part.text.length, 0) - (existing?.text.length ?? 0);
    const text = append ? (existing?.text ?? '') + value : value;
    const room = Math.max(0, 100_000 - other);
    if (text.length > room) this.truncated = true;
    this.parts.set(key, { id: key, sessionId: session, role, type, text: text.slice(0, room) });
    return true;
  }

  snapshot(): ChildDisplay {
    return {
      messages: [...this.parts.values()].filter(m => m.text || m.type === 'tool').map(m => ({ ...m })),
      ...(this.targetKind ? { targetKind: this.targetKind } : {}),
      toolCalls: this.calls.size,
      startedAt: this.startedAt,
      ...(this.finishedAt !== undefined ? { finishedAt: this.finishedAt } : {}),
      ...(this.truncated ? { truncated: true } : {}),
    };
  }
}
