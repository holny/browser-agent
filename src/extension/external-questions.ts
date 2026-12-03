import { listQuestions, readQuestionRequest, rejectQuestion, replyQuestion } from '@src/opencode-v1/questions';
import type { V1QuestionRequest } from '@src/opencode-v1/questions';

export interface ExternalQuestionBridgeOptions {
  baseUrl: string;
  directory: string;
  username?: string;
  password?: string;
  sessionId: string;
  signal: AbortSignal;
  ask: (request: V1QuestionRequest, signal: AbortSignal) => Promise<unknown>;
  onWaiting?: (waiting: boolean) => void;
  onError: (error: Error) => void;
  ownsSession?: (id: string) => boolean;
}

export function validQuestionAnswers(request: V1QuestionRequest, value: unknown): value is string[][] {
  return (
    Array.isArray(value) &&
    value.length === request.questions.length &&
    value.every((answer, index) => {
      const question = request.questions[index]!;
      return (
        Array.isArray(answer) &&
        answer.length > 0 &&
        (question.multiple || answer.length === 1) &&
        new Set(answer).size === answer.length &&
        answer.every(
          item =>
            typeof item === 'string' &&
            item.trim().length > 0 &&
            item.length <= 10000 &&
            (question.custom || question.options.some(option => option.label === item)),
        )
      );
    })
  );
}

export function createExternalQuestionBridge(options: ExternalQuestionBridgeOptions) {
  const sessions = new Set([options.sessionId]);
  const seen = new Set<string>();
  const revisions = new Map<string, number>();
  const pending = new Map<
    string,
    { request: V1QuestionRequest; controller: AbortController; cancelled: boolean; resolving: boolean }
  >();
  let closed = false;
  let revision = 0;
  let refreshId = 0;
  let appliedRefresh = 0;
  const owns = (sid: string) => sessions.has(sid) || options.ownsSession?.(sid) === true;
  const key = (sid: string, id: string) => JSON.stringify([sid, id]);
  const connection = {
    baseUrl: options.baseUrl,
    directory: options.directory,
    username: options.username,
    password: options.password,
  };
  const report = () => options.onError(new Error('V1 question response delivery failed or was not accepted'));
  const dismiss = (id: string) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    entry.controller.abort();
    if (!pending.size) options.onWaiting?.(false);
  };
  const resolve = async (id: string, answers?: string[][]) => {
    const entry = pending.get(id);
    if (!entry || entry.resolving || entry.cancelled) return;
    entry.resolving = true;
    try {
      if (answers && !closed) await replyQuestion({ ...connection, requestID: entry.request.id, answers });
      else await rejectQuestion({ ...connection, requestID: entry.request.id });
    } catch {
      if (!closed && !entry.cancelled) report();
    } finally {
      dismiss(id);
    }
  };
  const asked = (request: V1QuestionRequest) => {
    if (closed || options.signal.aborted || !owns(request.sessionID)) return;
    const id = key(request.sessionID, request.id);
    if (seen.has(id)) return;
    seen.add(id);
    revisions.set(id, ++revision);
    const entry = { request, controller: new AbortController(), cancelled: false, resolving: false };
    pending.set(id, entry);
    if (pending.size === 1) options.onWaiting?.(true);
    void (async () => {
      try {
        const answer = await options.ask(request, entry.controller.signal);
        if (entry.controller.signal.aborted || closed) return;
        if (answer === 'withdrawn' || answer === 'reject') return void resolve(id);
        if (!validQuestionAnswers(request, answer)) {
          options.onError(new Error('Invalid V1 question answer'));
          return void resolve(id);
        }
        await resolve(id, answer);
      } catch {
        if (!entry.controller.signal.aborted) {
          options.onError(new Error('V1 question prompt failed'));
          void resolve(id);
        }
      }
    })();
  };
  const handle = (event: { type: string; [key: string]: unknown }) => {
    if (closed || !event.properties || typeof event.properties !== 'object') return;
    const data = event.properties as Record<string, unknown>;
    if (event.type === 'question.asked') {
      const request = readQuestionRequest(data);
      if (request && owns(request.sessionID)) {
        revisions.set(key(request.sessionID, request.id), ++revision);
        asked(request);
      }
    } else if (event.type === 'question.replied' || event.type === 'question.rejected') {
      const sid = data.sessionID;
      const requestId = data.requestID ?? data.id;
      if (typeof sid !== 'string' || typeof requestId !== 'string' || !owns(sid)) return;
      const id = key(sid, requestId);
      revisions.set(id, ++revision);
      seen.add(id);
      const entry = pending.get(id);
      if (entry) entry.cancelled = true;
      dismiss(id);
    }
  };
  const refresh = async () => {
    const startedAt = revision;
    const currentRefresh = ++refreshId;
    try {
      const requests = await listQuestions({ ...connection, signal: options.signal });
      if (closed || options.signal.aborted || currentRefresh < appliedRefresh) return;
      appliedRefresh = currentRefresh;
      const present = new Set(
        requests.filter(request => owns(request.sessionID)).map(request => key(request.sessionID, request.id)),
      );
      for (const [id, entry] of pending) {
        if (!present.has(id) && (revisions.get(id) ?? 0) <= startedAt) {
          entry.cancelled = true;
          dismiss(id);
        }
      }
      requests.forEach(asked);
    } catch {
      if (!closed && !options.signal.aborted) options.onError(new Error('V1 pending questions could not be retrieved'));
    }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    options.signal.removeEventListener('abort', close);
    for (const [id, entry] of pending) {
      entry.controller.abort();
      void resolve(id);
      dismiss(id);
    }
  };
  options.signal.addEventListener('abort', close, { once: true });
  if (options.signal.aborted) close();
  return {
    handle,
    refresh,
    close,
    addSession: (sid: string) => {
      if (!closed) sessions.add(sid);
    },
  };
}
