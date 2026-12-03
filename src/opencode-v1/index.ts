// The external V1 engine (an OpenCode 1.14 fork) HTTP client: the project directory rides on every
// instance request as ?directory= (the server's instance middleware binds each request to that directory and
// bootstraps the directory's instance on first touch).
// Messages are sent asynchronously (prompt_async returns 204) and progress arrives on the global /event SSE
// stream, where each frame is data: {"type": "<event>", "properties": {...}} with server.connected/heartbeat
// keepalives.

import { DirectoryProbeError, TransportError } from '@src/opencode-v2';
import { v1Fetch, v1Headers, v1Json } from './auth';
import type { V1Credentials } from './auth';
export { v1Headers } from './auth';
export { listPermissions } from './permissions';

const trim = (url: string) => url.replace(/\/+$/, '');

/** Fetch against the V1 instance routes, carrying the project directory the way the server expects. */
function request(url: string, directory: string, init?: RequestInit & { signal?: AbortSignal }): Promise<Response> {
  const target = new URL(url);
  target.searchParams.set('directory', directory);
  return v1Fetch(target.toString(), { ...init, signal: init?.signal });
}

/** 保活心跳：fork 定制——服务以 heartbeatTimeout 启动时，30 秒内无心跳即自我退出；成功返回 200/true。 */
export async function postHeartbeat(
  options: V1Credentials & { baseUrl: string; signal?: AbortSignal },
): Promise<boolean> {
  const response = await v1Fetch(`${trim(options.baseUrl)}/heartbeat`, {
    method: 'POST',
    headers: v1Headers(options),
    signal: options.signal,
  });
  return response.ok;
}

/**
 * 探活（保活合一）：优先 POST /heartbeat（存在即顺带保活）；该接口不存在（404/405，非 fork 定制）时
 * 回退官方 /global/health。网络错误原样抛出（服务未启动/地址不对）。
 */
export async function probeLiveness(
  options: V1Credentials & { baseUrl: string; directory?: string; signal?: AbortSignal },
): Promise<{ version?: string }> {
  let response: Response;
  try {
    const url = new URL(`${trim(options.baseUrl)}/heartbeat`);
    if (options.directory) url.searchParams.set('directory', options.directory);
    response = await v1Fetch(url.toString(), {
      method: 'POST',
      headers: v1Headers(options),
      signal: options.signal,
    });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new TransportError('network', `cannot reach the V1 service (${cause})`);
  }
  if (response.ok) return {};
  if (response.status !== 404 && response.status !== 405)
    throw new TransportError('http', `the V1 service answered ${response.status}`, response.status);
  return checkService(options);
}

/** 探活：全局路由 /global/health，HTTP 200 且 healthy 为 true 才算就绪（与目录无关）。 */
export async function checkService(
  options: V1Credentials & { baseUrl: string; signal?: AbortSignal },
): Promise<{ version?: string }> {
  let response: Response;
  try {
    response = await v1Fetch(`${trim(options.baseUrl)}/global/health`, {
      headers: v1Headers(options),
      signal: options.signal,
    });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new TransportError('network', `cannot reach the V1 service (${cause})`);
  }
  if (!response.ok) throw new TransportError('http', `the V1 service answered ${response.status}`, response.status);
  const data = (await response.json().catch(() => ({}))) as { healthy?: unknown; version?: unknown };
  if (data.healthy !== true) throw new TransportError('invalid-response', 'the V1 service is not healthy');
  return typeof data.version === 'string' ? { version: data.version } : {};
}

/** Creates one OpenCode session on the given project directory. */
export async function createSession(
  options: V1Credentials & {
    baseUrl: string;
    directory: string;
    signal?: AbortSignal;
  },
): Promise<{ id: string }> {
  const response = await request(`${trim(options.baseUrl)}/session`, options.directory, {
    method: 'POST',
    headers: v1Headers(options, { 'content-type': 'application/json' }),
    body: JSON.stringify({}),
    signal: options.signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = (await v1Json(response)) as { id?: string };
  if (!data.id) throw new Error('the V1 service returned a session without an id');
  return { id: data.id };
}

/** The service's providers, each with its models (id + display name) and whether it carries an API key. */
export async function listProviders(
  options: V1Credentials & { baseUrl: string; directory: string; signal?: AbortSignal },
): Promise<
  Array<{
    id: string;
    name: string;
    hasKey: boolean;
    connected?: boolean;
    models: Array<{ id: string; name: string; contextWindow?: number; apiId?: string; baseURL?: string }>;
    /** Provider 的连接信息（模型载入成内置 provider 用）；老服务缺省。 */
    apiKey?: string;
    baseURL?: string;
  }>
> {
  const response = await request(`${trim(options.baseUrl)}/provider`, options.directory, {
    headers: v1Headers(options),
    signal: options.signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = (await v1Json(response)) as {
    connected?: string[];
    all?: Array<{
      id?: string;
      name?: string;
      key?: string;
      options?: { apiKey?: string; baseURL?: string };
      models?: Record<string, { name?: string; limit?: { context?: number }; api?: { id?: string; url?: string } }>;
    }>;
  };
  return (data.all ?? [])
    .filter(p => typeof p.id === 'string' && p.models && Object.keys(p.models).length > 0)
    .map(p => {
      const apiKey = typeof p.options?.apiKey === 'string' ? p.options.apiKey : p.key;
      const baseURL = typeof p.options?.baseURL === 'string' && p.options.baseURL ? p.options.baseURL : undefined;
      return {
        id: p.id as string,
        name: typeof p.name === 'string' && p.name ? p.name : (p.id as string),
        hasKey: typeof apiKey === 'string' && apiKey !== '',
        ...(Array.isArray(data.connected) ? { connected: data.connected.includes(p.id as string) } : {}),
        ...(typeof apiKey === 'string' ? { apiKey } : {}),
        ...(baseURL ? { baseURL } : {}),
        models: Object.entries(p.models!).map(([id, meta]) => ({
          id,
          name: typeof meta?.name === 'string' && meta.name ? meta.name : id,
          ...(typeof meta?.limit?.context === 'number' ? { contextWindow: meta.limit.context } : {}),
          ...(typeof meta?.api?.id === 'string' && meta.api.id ? { apiId: meta.api.id } : {}),
          ...(baseURL || typeof meta?.api?.url === 'string' ? { baseURL: baseURL ?? meta.api?.url } : {}),
        })),
      };
    });
}

/** Fire-and-forget prompt: 204 means accepted; progress arrives on the event stream. The model is explicit -
 * the service's configured default may point at a provider without credentials ("No model is chosen"). */
export async function promptAsync(
  options: V1Credentials & {
    baseUrl: string;
    directory: string;
    sessionId: string;
    text: string;
    model?: { providerID: string; modelID: string };
    /** 本条消息使用的 agent（V1 原生 PromptInput.agent）。 */
    agent?: string;
    /** 本条消息的 system 覆盖（V1 原生 PromptInput.system）：按条注入，不影响其他会话。 */
    system?: string;
    signal?: AbortSignal;
  },
): Promise<void> {
  const text = options.text;
  const response = await request(
    `${trim(options.baseUrl)}/session/${options.sessionId}/prompt_async`,
    options.directory,
    {
      method: 'POST',
      headers: v1Headers(options, { 'content-type': 'application/json' }),
      body: JSON.stringify({
        text,
        parts: [{ type: 'text', text }],
        ...(options.model ? { model: options.model } : {}),
        ...(options.agent ? { agent: options.agent } : {}),
        ...(options.system ? { system: options.system } : {}),
      }),
      signal: options.signal,
    },
  );
  if (!response.ok && response.status !== 204) throw new Error(`HTTP ${response.status}`);
}

/** V1 的 agent 清单（GET /agent）：Agent 类型下拉的选项来源。 */
export async function listAgents(
  options: V1Credentials & {
    baseUrl: string;
    directory: string;
    signal?: AbortSignal;
  },
): Promise<Array<{ name: string; mode?: string; description?: string }>> {
  const response = await request(`${trim(options.baseUrl)}/agent`, options.directory, {
    headers: v1Headers(options),
    signal: options.signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = (await v1Json(response)) as Array<Record<string, unknown>>;
  return (Array.isArray(data) ? data : [])
    .filter((a): a is Record<string, unknown> & { name: string } => typeof a?.name === 'string')
    .map(a => ({
      name: a.name,
      ...(typeof a.mode === 'string' ? { mode: a.mode } : {}),
      ...(typeof a.description === 'string' ? { description: a.description } : {}),
    }));
}

/** Interrupts the session's running turn. */
export async function abortSession(
  options: V1Credentials & {
    baseUrl: string;
    directory: string;
    sessionId: string;
    signal?: AbortSignal;
  },
): Promise<void> {
  const response = await request(`${trim(options.baseUrl)}/session/${options.sessionId}/abort`, options.directory, {
    method: 'POST',
    headers: v1Headers(options),
    signal: options.signal,
  });
  if (!response.ok && response.status !== 204) throw new Error(`HTTP ${response.status}`);
}

/** 目录级校验：/global/health 探活 + GET /path?directory= 触发目录实例初始化（首请求同步等配置+插件就绪，
 * 失败自动从缓存摘除可重试）并回显目录解析结果。目录初始化失败抛 DirectoryProbeError。 */
/** 一次 /path 询问：目录实例未就绪（HTTP 错）时返回 null 由上层重试（boot 失败会自动摘缓存，重试即重新初始化）。 */
async function askPath(
  options: V1Credentials & {
    baseUrl: string;
    directory: string;
    signal?: AbortSignal;
  },
): Promise<{ directory: string; worktree?: string } | null> {
  let response: Response;
  try {
    response = await request(`${trim(options.baseUrl)}/path`, options.directory, {
      headers: v1Headers(options),
      signal: options.signal,
    });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new TransportError('network', `cannot reach the V1 service (${cause})`);
  }
  if (!response.ok) return null;
  const data = (await response.json().catch(() => ({}))) as { directory?: unknown; worktree?: unknown };
  return {
    directory: typeof data.directory === 'string' && data.directory ? data.directory : options.directory,
    worktree: typeof data.worktree === 'string' ? data.worktree : undefined,
  };
}

/** 目录级校验：/global/health 探活 + GET /path?directory= 触发目录实例初始化（首请求同步等配置+插件就绪，
 * 失败自动摘缓存可重试——一次 5xx 不代表目录坏了，这里重试一次再定论）并回显目录解析结果。
 * worktree 为 / 表示该目录不在任何 git 仓库内（走全局项目路径），由调用方决定是否提示。 */
export async function probeV1Service(
  options: V1Credentials & {
    baseUrl: string;
    directory: string;
    signal?: AbortSignal;
  },
): Promise<{ version?: string; directory: string; worktree?: string }> {
  const info = await checkService(options);
  let answer = await askPath(options);
  if (!answer) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    answer = await askPath(options);
    if (!answer) throw new DirectoryProbeError(`the V1 service answered an error for the directory`);
  }
  return { version: info.version, directory: answer.directory, worktree: answer.worktree };
}

// ---- 事件流 ----

/** The V1 events the engine consumes; unknown types are handed through for forward compatibility. */
export interface V1Event {
  type: string;
  properties: Record<string, unknown>;
}

interface RawMessage {
  role?: string;
  id?: string;
  time?: { completed?: number | string };
  tokens?: Record<string, unknown>;
  modelID?: string;
  providerID?: string;
  cost?: number;
  /** 失败轮次：NamedError.toObject() 形状（{name, data:{message…}}）。 */
  error?: { name?: string; data?: { message?: string } };
}

export async function subscribeEvents(
  options: V1Credentials & {
    baseUrl: string;
    directory: string;
    signal: AbortSignal;
    onEvent: (event: V1Event) => void;
  },
): Promise<{ close: () => void }> {
  options.signal.throwIfAborted();
  const controller = new AbortController();
  const relay = () => controller.abort();
  options.signal.addEventListener('abort', relay, { once: true });
  let response: Response;
  try {
    response = await request(`${trim(options.baseUrl)}/event`, options.directory, {
      headers: v1Headers(options),
      signal: controller.signal,
    });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    options.signal.removeEventListener('abort', relay);
    controller.abort();
    throw error;
  }
  if (!response.body) throw new Error(`HTTP ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  let frameSize = 0;
  let reason: string | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    options.signal.removeEventListener('abort', relay);
    controller.abort();
    void reader.cancel().catch(() => undefined);
  };
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        if (done && buffer.endsWith('\r')) buffer += '\n';
        for (;;) {
          const boundary = buffer.search(/[\r\n]/);
          if (boundary < 0 || (buffer[boundary] === '\r' && boundary === buffer.length - 1)) break;
          const line = buffer.slice(0, boundary);
          const width = buffer[boundary] === '\r' && buffer[boundary + 1] === '\n' ? 2 : 1;
          buffer = buffer.slice(boundary + width);
          frameSize += line.length + width;
          if (frameSize > 1024 * 1024) {
            reason = 'frame_too_large';
            break;
          }
          if (!line) {
            const payload = data.join('\n');
            data = [];
            frameSize = 0;
            if (payload) {
              try {
                const parsed = JSON.parse(payload) as V1Event;
                options.onEvent(parsed);
              } catch {
                continue;
              }
            }
          } else if (!line.startsWith(':')) {
            const colon = line.indexOf(':');
            const field = colon < 0 ? line : line.slice(0, colon);
            let value = colon < 0 ? '' : line.slice(colon + 1);
            if (value.startsWith(' ')) value = value.slice(1);
            if (field === 'data') data.push(value);
          }
        }
        if (frameSize + buffer.length > 1024 * 1024) reason = 'frame_too_large';
        if (reason || done) break;
      }
    } catch {
      // abort 或网络中断：由上层按 stream.ended 语义处理
    }
    if (!closed) {
      closed = true;
      options.signal.removeEventListener('abort', relay);
      if (reason) {
        controller.abort();
        void reader.cancel().catch(() => undefined);
      }
      options.onEvent({ type: 'stream.ended', properties: reason ? { reason } : {} });
    }
  })();
  return { close };
}

// ---- 事件载荷的窄读取（V1 的消息/部件结构按需读取，宽松解析） ----
import type { Usage } from '@src/store/types';

export interface V1MessageUpdated {
  sessionID: string;
  role: 'user' | 'assistant';
  messageID: string;
  completed: boolean;
  tokens?: Record<string, unknown>;
  /** 失败轮次的消息级错误（NamedError.toObject()）：引擎据此结束运行。 */
  error?: { name?: string; data?: { message?: string } };
  /** 规范化的消息统计（assistant 才有，随 message.updated 反复校准）。 */
  usage?: Usage;
  model?: { providerId: string; model: string };
  cost?: number;
}

/** message.updated 的 properties：只取引擎需要的字段。 */
export function readMessageUpdated(properties: Record<string, unknown>): V1MessageUpdated | null {
  const sessionID = typeof properties.sessionID === 'string' ? properties.sessionID : '';
  const info = (properties.info ?? {}) as RawMessage;
  const role = info.role === 'assistant' || info.role === 'user' ? info.role : null;
  if (!sessionID || !role || !info.id) return null;
  const completed = typeof info.time === 'object' && info.time !== null && info.time.completed !== undefined;
  const tokens = (info.tokens ?? {}) as {
    input?: unknown;
    output?: unknown;
    reasoning?: unknown;
    cache?: { read?: unknown; write?: unknown };
  };
  const usage: Usage | undefined =
    typeof tokens.input === 'number' || typeof tokens.output === 'number'
      ? {
          input: (tokens.input as number) ?? 0,
          output: (tokens.output as number) ?? 0,
          cacheRead: (tokens.cache?.read as number) ?? 0,
          cacheWrite: (tokens.cache?.write as number) ?? 0,
          ...(typeof tokens.reasoning === 'number' ? { reasoning: tokens.reasoning } : {}),
          ...(typeof info.cost === 'number' ? { cost: info.cost } : {}),
        }
      : undefined;
  return {
    sessionID,
    role,
    messageID: info.id,
    completed,
    tokens: info.tokens,
    usage,
    error:
      info.error && typeof info.error === 'object'
        ? { data: { message: 'the V1 engine reported an error' } }
        : undefined,
    model:
      typeof info.providerID === 'string' && typeof info.modelID === 'string'
        ? { providerId: info.providerID, model: info.modelID }
        : undefined,
    ...(typeof info.cost === 'number' ? { cost: info.cost } : {}),
  };
}

export interface V1PartUpdated {
  sessionID: string;
  partID: string;
  messageID: string;
  type: string;
  text: string;
  /** 工具部件的调用 id（模型视角的 toolCallId），缺省退回部件 id。 */
  callID?: string;
  tool?: string;
  toolState?: {
    status?: string;
    input?: Record<string, unknown>;
    output?: string;
    title?: string;
    /** task 工具在这里带子会话 id。 */
    metadata?: Record<string, unknown>;
  };
  /** 工具的结构化元数据（task 工具在这里带子会话 id）。 */
  metadata?: Record<string, unknown>;
}

/** message.part.updated 的 properties：文本与工具两种部件的窄读取。 */
export function readPartUpdated(properties: Record<string, unknown>): V1PartUpdated | null {
  const sessionID = typeof properties.sessionID === 'string' ? properties.sessionID : '';
  const part = (properties.part ?? {}) as Record<string, unknown>;
  const partID = typeof part.id === 'string' ? part.id : '';
  const messageID = typeof part.messageID === 'string' ? part.messageID : '';
  const type = typeof part.type === 'string' ? part.type : '';
  if (!sessionID || !partID || !messageID || !type) return null;
  if (type === 'text' || type === 'reasoning')
    return { sessionID, partID, messageID, type, text: typeof part.text === 'string' ? part.text : '' };
  if (type === 'tool') {
    const state = (part.state ?? {}) as Record<string, unknown>;
    if (state.status === 'error') {
      return {
        sessionID,
        partID,
        messageID,
        type,
        text: 'The V1 tool failed.',
        callID: typeof part.callID === 'string' ? part.callID : undefined,
        tool: typeof part.tool === 'string' ? part.tool : '',
        toolState: { status: 'error', output: 'The V1 tool failed.' },
      };
    }
    return {
      sessionID,
      partID,
      messageID,
      type,
      text: typeof state.output === 'string' ? state.output : '',
      callID: typeof part.callID === 'string' ? part.callID : undefined,
      tool: typeof part.tool === 'string' ? part.tool : '',
      toolState: {
        status: typeof state.status === 'string' ? state.status : undefined,
        input: (state.input ?? {}) as Record<string, unknown>,
        output: typeof state.output === 'string' ? state.output : undefined,
        title: typeof state.title === 'string' ? state.title : undefined,
        metadata: (state.metadata ?? undefined) as Record<string, unknown> | undefined,
      },
      metadata: (part.metadata ?? undefined) as Record<string, unknown> | undefined,
    };
  }
  return { sessionID, partID, messageID, type, text: '' };
}

export interface V1PartDelta {
  sessionID: string;
  messageID: string;
  partID: string;
  field: string;
  delta: string;
}

/** message.part.delta 的 properties：field 区分文本/推理等部件字段的增量。 */
export function readPartDelta(properties: Record<string, unknown>): V1PartDelta | null {
  const sessionID = typeof properties.sessionID === 'string' ? properties.sessionID : '';
  const messageID = typeof properties.messageID === 'string' ? properties.messageID : '';
  const partID = typeof properties.partID === 'string' ? properties.partID : '';
  const field = typeof properties.field === 'string' ? properties.field : '';
  const delta = typeof properties.delta === 'string' ? properties.delta : '';
  if (!sessionID || !messageID || !partID || !field) return null;
  return { sessionID, messageID, partID, field, delta };
}

/** session.error 的 properties：NamedError.toObject() 形状的窄读取。 */
export interface V1SessionError {
  sessionID: string;
  message: string;
  /** NamedError.data 里的上游细节（状态码/响应体截断），展示时拼在 message 后。 */
  detail?: string;
}

export function readSessionError(properties: Record<string, unknown>): V1SessionError | null {
  const sessionID = typeof properties.sessionID === 'string' ? properties.sessionID : '';
  if (!sessionID) return null;
  // 服务的 error 是 NamedError：{name, data:{message, statusCode, responseBody…}}，细节在 data 里。
  const error = (properties.error ?? {}) as {
    message?: unknown;
    name?: unknown;
    data?: { message?: unknown; statusCode?: unknown; responseBody?: unknown };
  };
  const data = error.data ?? {};
  const message = 'the V1 engine reported an error';
  const bits = [
    Number.isInteger(data.statusCode) && Number(data.statusCode) >= 100 && Number(data.statusCode) <= 599
      ? `HTTP ${data.statusCode}`
      : '',
  ].filter(Boolean);
  return { sessionID, message, ...(bits.length ? { detail: bits.join(' ') } : {}) };
}

export interface V1SessionIdle {
  sessionID: string;
}

/** session.idle 的 properties：回合结束信号。 */
export function readSessionIdle(properties: Record<string, unknown>): V1SessionIdle | null {
  const sessionID = typeof properties.sessionID === 'string' ? properties.sessionID : '';
  if (!sessionID) return null;
  return { sessionID };
}

export interface V1PermissionAsked {
  sessionID: string;
  requestID: string;
  /** 权限动作名（如 bash、edit）。 */
  permission: string;
  /** 资源模式列表（如命令/文件模式），展示在卡片上。 */
  patterns: string[];
}

/** permission.asked 的 properties：子代理会话的权限询问。 */
export function readPermissionAsked(properties: Record<string, unknown>): V1PermissionAsked | null {
  const sessionID = typeof properties.sessionID === 'string' ? properties.sessionID : '';
  const requestID = typeof properties.id === 'string' ? properties.id : '';
  const permission = typeof properties.permission === 'string' ? properties.permission : '';
  if (!sessionID || !requestID || !permission) return null;
  const patterns = Array.isArray(properties.patterns)
    ? properties.patterns.filter((p): p is string => typeof p === 'string')
    : [];
  return { sessionID, requestID, permission, patterns };
}

/** 应答子代理会话的权限询问：once / always（引擎按项目持久记忆）/ reject。 */
export async function replyPermission(
  options: V1Credentials & {
    baseUrl: string;
    directory?: string;
    requestID: string;
    reply: 'once' | 'always' | 'reject';
    message?: string;
    signal?: AbortSignal;
  },
): Promise<void> {
  const url = new URL(`${trim(options.baseUrl)}/permission/${encodeURIComponent(options.requestID)}/reply`);
  if (options.directory !== undefined) url.searchParams.set('directory', options.directory);
  const response = await v1Fetch(url, {
    method: 'POST',
    headers: v1Headers(options, { 'content-type': 'application/json' }),
    body: JSON.stringify({ reply: options.reply, ...(options.message ? { message: options.message } : {}) }),
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}
