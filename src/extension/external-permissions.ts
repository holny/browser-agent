import { listPermissions, replyPermission } from '@src/opencode-v1';
import { listSessionPermissions, PermissionRequestSchema, replySessionPermission } from '@src/opencode-v2';

export interface ExternalPermissionBridgeOptions {
  kind: 'opencode-v1' | 'opencode-v2';
  baseUrl: string;
  directory: string;
  password?: string;
  username?: string;
  sessionId: string;
  signal: AbortSignal;
  ask: (data: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
  autoAllow?: boolean;
  timeoutMs?: number;
  onWaiting?: (waiting: boolean) => void;
  onError: (error: Error) => void;
  ownsSession?: (sid: string) => boolean;
}

export interface ExternalPermissionBridge {
  handle(event: { type: string; [key: string]: unknown }): void;
  refresh(): Promise<void>;
  close(): void;
  addSession(sid: string): void;
}

interface Pending {
  id: string;
  sessionId: string;
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  replying: boolean;
  cancelled: boolean;
}

export function createExternalPermissionBridge(options: ExternalPermissionBridgeOptions): ExternalPermissionBridge {
  const sessions = new Set([options.sessionId]);
  const seen = new Set<string>();
  const pending = new Map<string, Pending>();
  let closed = false;
  let waiting = 0;
  const report = (error: unknown) => options.onError(error instanceof Error ? error : new Error(String(error)));
  const keyOf = (sid: string, id: string) => JSON.stringify([sid, id]);
  const owns = (sid: string) => sessions.has(sid) || options.ownsSession?.(sid) === true;
  const dismiss = (entry: Pending) => {
    clearTimeout(entry.timer);
    if (!entry.controller.signal.aborted) {
      entry.controller.abort();
      if (--waiting === 0) options.onWaiting?.(false);
    }
  };
  const reply = async (entry: Pending, decision: 'once' | 'always' | 'reject') => {
    if (entry.replying || entry.cancelled) return;
    entry.replying = true;
    dismiss(entry);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (entry.cancelled) return;
        if (closed) decision = 'reject';
        try {
          if (options.kind === 'opencode-v1') {
            await replyPermission({
              baseUrl: options.baseUrl,
              username: options.username,
              password: options.password,
              directory: options.directory,
              requestID: entry.id,
              reply: decision,
            });
          } else {
            await replySessionPermission({
              baseUrl: options.baseUrl,
              ...(options.password ? { password: options.password } : {}),
              timeoutMs: 5000,
              sessionId: entry.sessionId,
              requestId: entry.id,
              decision,
            });
          }
          return;
        } catch (error) {
          if (entry.cancelled) return;
          if (attempt === 1) throw error;
          await new Promise(resolve => setTimeout(resolve, 150));
        }
      }
    } catch (error) {
      report(
        new Error(
          `Permission ${entry.id} reply delivery is unknown: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    } finally {
      pending.delete(keyOf(entry.sessionId, entry.id));
    }
  };
  const asked = (raw: Record<string, unknown>) => {
    if (closed || options.signal.aborted) return;
    let id: string;
    let sessionId: string;
    let action: string;
    let resources: string[];
    let remember: unknown;
    if (options.kind === 'opencode-v2') {
      const parsed = PermissionRequestSchema.safeParse(raw);
      if (!parsed.success) return;
      ({ id, sessionID: sessionId, action, resources } = parsed.data);
      remember = parsed.data.save;
    } else {
      if (typeof raw.id !== 'string' || typeof raw.sessionID !== 'string' || typeof raw.permission !== 'string') return;
      id = raw.id;
      sessionId = raw.sessionID;
      action = raw.permission;
      resources = Array.isArray(raw.patterns) ? raw.patterns.filter((p): p is string => typeof p === 'string') : [];
      remember = raw.always;
    }
    const key = keyOf(sessionId, id);
    if (!owns(sessionId) || seen.has(key)) return;
    seen.add(key);
    sessions.add(sessionId);
    const entry: Pending = { id, sessionId, controller: new AbortController(), replying: false, cancelled: false };
    pending.set(key, entry);
    waiting++;
    if (waiting === 1) options.onWaiting?.(true);
    const canRemember =
      Array.isArray(remember) && remember.some(value => typeof value === 'string' && value.length > 0);
    if (options.autoAllow) {
      void reply(entry, 'once');
      return;
    }
    entry.timer = setTimeout(() => void reply(entry, 'reject'), options.timeoutMs ?? 120_000);
    void (async () => {
      try {
        const answer = await options.ask(
          {
            action,
            resources,
            canRemember,
            description: typeof raw.message === 'string' ? raw.message : `${action}: ${resources.join(', ')}`,
            sourceAgent: options.kind,
            sessionId,
          },
          entry.controller.signal,
        );
        if (entry.controller.signal.aborted || closed) return;
        await reply(
          entry,
          answer === 'approve' ? 'once' : answer === 'approve-always' && canRemember ? 'always' : 'reject',
        );
      } catch (error) {
        if (entry.controller.signal.aborted) return;
        report(error);
        void reply(entry, 'reject');
      }
    })();
  };
  const handle: ExternalPermissionBridge['handle'] = event => {
    if (closed) return;
    const raw = options.kind === 'opencode-v1' ? event.properties : event;
    if (!raw || typeof raw !== 'object') return;
    const data = raw as Record<string, unknown>;
    if (event.type === 'permission.asked') asked(data);
    if (event.type === 'permission.replied') {
      const sid = data.sessionID;
      const id = data.requestID ?? data.id;
      if (typeof sid !== 'string' || typeof id !== 'string' || !owns(sid)) return;
      const key = keyOf(sid, id);
      seen.add(key);
      const entry = pending.get(key);
      if (entry) {
        entry.cancelled = true;
        dismiss(entry);
        pending.delete(key);
      }
    }
  };
  const refresh = async () => {
    if (closed || options.signal.aborted) return;
    try {
      if (options.kind === 'opencode-v1') {
        const requests = await listPermissions({
          baseUrl: options.baseUrl,
          username: options.username,
          password: options.password,
          directory: options.directory,
          signal: options.signal,
        });
        requests.forEach(asked);
      } else {
        await Promise.all(
          [...sessions].map(async sessionId => {
            const requests = await listSessionPermissions({
              baseUrl: options.baseUrl,
              password: options.password,
              timeoutMs: 5000,
              sessionId,
            });
            requests.forEach(asked);
          }),
        );
      }
    } catch (error) {
      if (!closed && !options.signal.aborted) report(error);
    }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    options.signal.removeEventListener('abort', close);
    for (const entry of pending.values()) {
      dismiss(entry);
      void reply(entry, 'reject');
    }
  };
  options.signal.addEventListener('abort', close, { once: true });
  if (options.signal.aborted) close();
  return {
    handle,
    refresh,
    close,
    addSession: sid => {
      if (!closed) sessions.add(sid);
    },
  };
}
