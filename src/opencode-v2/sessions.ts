import { z } from 'zod';
import { parseLocalServiceUrl, serviceHttpUrl } from './url-policy';
import { connectService, serviceRequest, parseResponseBody, TransportError, type HttpOptions } from './http';

const AbsoluteDirectorySchema = z
  .string()
  .refine(directory => /^(?:\/|[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(directory) && !directory.includes('\0'));
const LocationSchema = z.object({ directory: AbsoluteDirectorySchema });
const CreatedSessionSchema = z.object({ data: z.object({ id: z.string().min(1) }) });
const PromptAdmittedSchema = z.object({ data: z.unknown() });
const InterruptedSchema = z.object({ interrupted: z.boolean() });

/** True when the service answered 404 for this directory on the location endpoint: the directory does not
 * exist on the service machine, and nothing in the service creates it. */
export function isDirectoryMissing(error: unknown): boolean {
  return (
    error instanceof TransportError &&
    error.failure === 'http' &&
    error.status === 404 &&
    error.message.includes('/api/location')
  );
}

/** 目录级探活失败：目录初始化或就绪检查未通过，reason 为服务端给出的原因。 */
export class DirectoryProbeError extends Error {
  constructor(public readonly reason: string) {
    super(`the directory is not ready: ${reason}`);
    this.name = 'DirectoryProbeError';
  }
}

const PROBE_LOADING_POLLS = 8;
const PROBE_POLL_INTERVAL_MS = 1000;

/**
 * 目录级探活（V2 对接文档 22-api-info）：GET /api/info 带 x-opencode-directory 头，读 location.status ——
 * ready 通过；unknown 先经 /api/location 初始化目录再重查；loading 轮询至就绪；failed 按原因报错。
 * 网络层错误（URL 不对/服务未启动/密码不对）由 serviceRequest 的 TransportError 原样抛出。
 */
export async function probeService(
  options: HttpOptions & { directory: string },
): Promise<{ version: string; directory: string }> {
  const base = parseLocalServiceUrl(options.baseUrl);
  const infoUrl = serviceHttpUrl(base, 'api/info');
  const ask = async (): Promise<{
    version?: unknown;
    location?: { status?: unknown; reason?: unknown; directory?: unknown };
  }> => {
    const response = await serviceRequest(options, infoUrl, {
      method: 'GET',
      headers: { 'x-opencode-directory': encodeURIComponent(options.directory) },
    });
    return (await response.json().catch(() => ({}))) as {
      version?: unknown;
      location?: { status?: unknown; reason?: unknown; directory?: unknown };
    };
  };
  let answer = await ask();
  // 文档要求解码容忍字段缺省：响应没有 location（老服务/未实现目录级状态）时按进程级就绪通过。
  if (answer.location === undefined) {
    const info = await connectService(options);
    return { version: info.version, directory: options.directory };
  }
  if (answer.location?.status === 'unknown') {
    // 目录未在本进程初始化：先调 /api/location 初始化（目录缺失/非法等错误原样抛出），再重查。
    await resolveLocation(options);
    answer = await ask();
  }
  for (let i = 0; ; i++) {
    const status = answer.location?.status;
    if (status === 'ready')
      return {
        version: typeof answer.version === 'string' ? answer.version : '',
        directory:
          typeof answer.location?.directory === 'string' && answer.location.directory
            ? answer.location.directory
            : options.directory,
      };
    if (status === 'loading') {
      if (i >= PROBE_LOADING_POLLS) throw new DirectoryProbeError('the service directory is still loading');
      await new Promise(resolve => setTimeout(resolve, PROBE_POLL_INTERVAL_MS));
      answer = await ask();
      continue;
    }
    const reason =
      status === 'failed'
        ? 'the service directory failed to initialize'
        : 'the service answered without a valid location status';
    throw new DirectoryProbeError(reason);
  }
}

export async function resolveLocation(options: HttpOptions & { directory: string }): Promise<string> {
  if (!AbsoluteDirectorySchema.safeParse(options.directory).success)
    throw new TransportError('invalid-directory', 'an explicit absolute directory is required');
  const base = parseLocalServiceUrl(options.baseUrl);
  const url = serviceHttpUrl(base, 'api/location');
  url.searchParams.set('location[directory]', options.directory);
  const response = await serviceRequest(options, url, { method: 'GET' });
  return (await parseResponseBody(response, LocationSchema, 'location')).directory;
}

/** One OpenCode session for one run; its id is the only surface later calls need. */
export async function createSession(
  options: HttpOptions & {
    directory: string;
    title?: string;
    providerID?: string;
    modelID?: string;
    /** 子会话挂的 agent（bc2 原生可选字段，如专用子代理 agent）。 */
    agent?: string;
  },
): Promise<string> {
  if (!AbsoluteDirectorySchema.safeParse(options.directory).success)
    throw new TransportError('invalid-directory', 'an explicit absolute directory is required');
  const base = parseLocalServiceUrl(options.baseUrl);
  const model =
    options.providerID && options.modelID ? { id: options.modelID, providerID: options.providerID } : undefined;
  const response = await serviceRequest(options, serviceHttpUrl(base, 'api/session'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      location: { directory: options.directory },
      ...(model ? { model } : {}),
      ...(options.agent ? { agent: options.agent } : {}),
      ...(options.title ? { title: options.title } : {}),
    }),
  });
  const parsed = await parseResponseBody(response, CreatedSessionSchema, 'created session');
  return parsed.data.id;
}

/** Durably admits one user message; the answer arrives later on the event stream. */
export async function promptSession(options: HttpOptions & { sessionId: string; text: string }): Promise<void> {
  const base = parseLocalServiceUrl(options.baseUrl);
  const path = `api/session/${encodeURIComponent(options.sessionId)}/prompt`;
  const response = await serviceRequest(options, serviceHttpUrl(base, path), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: options.text }),
  });
  await parseResponseBody(response, PromptAdmittedSchema, 'prompt admission');
}

/** Switches the session's model for the subsequent provider turns (POST api/session/:id/model). */
export async function switchSessionModel(
  options: HttpOptions & { sessionId: string; providerID: string; modelID: string },
): Promise<void> {
  const base = parseLocalServiceUrl(options.baseUrl);
  const path = `api/session/${encodeURIComponent(options.sessionId)}/model`;
  const response = await serviceRequest(options, serviceHttpUrl(base, path), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: { providerID: options.providerID, id: options.modelID } }),
  });
  if (!response.ok) throw new Error(`the model switch answered ${response.status}`);
}

/** Interrupts the session's active execution; true when one was running. */
export async function interruptSession(options: HttpOptions & { sessionId: string }): Promise<boolean> {
  const base = parseLocalServiceUrl(options.baseUrl);
  const path = `api/session/${encodeURIComponent(options.sessionId)}/interrupt`;
  const response = await serviceRequest(options, serviceHttpUrl(base, path), { method: 'POST' });
  const parsed = await parseResponseBody(response, InterruptedSchema, 'interrupt answer');
  return parsed.interrupted;
}

const ModelListSchema = z.object({
  location: z.unknown().optional(),
  data: z.array(
    z.object({
      providerID: z.string(),
      modelID: z.string(),
      name: z.string(),
      providerName: z.string().optional(),
      // 服务的模型窗口（输入框旁的上下文使用率条用它算百分比）；老服务缺省。
      limit: z.object({ context: z.number() }).partial().optional(),
      // Provider 连接信息（模型载入成内置 provider 用）：老服务缺省。
      settings: z.object({ baseURL: z.string(), apiKey: z.string() }).partial().optional(),
      // 推理档位（low/medium/high…）：映射为模型的 reasoning effort 支持。
      variants: z.array(z.object({ id: z.string() })).optional(),
    }),
  ),
});

/** The service's chat models, as providerID + modelID pairs. */
export async function listModels(options: HttpOptions & { directory?: string }): Promise<
  Array<{
    providerID: string;
    modelID: string;
    name: string;
    providerName?: string;
    contextWindow?: number;
    baseURL?: string;
    apiKey?: string;
    variants?: string[];
  }>
> {
  const base = parseLocalServiceUrl(options.baseUrl);
  const response = await serviceRequest(options, serviceHttpUrl(base, 'api/model'), {
    method: 'GET',
    headers: options.directory ? { 'x-opencode-directory': encodeURIComponent(options.directory) } : {},
  });
  const parsed = await parseResponseBody(response, ModelListSchema, 'model list');
  return parsed.data.map(m => ({
    providerID: m.providerID,
    modelID: m.modelID,
    name: m.name,
    ...(m.providerName ? { providerName: m.providerName } : {}),
    ...(typeof m.limit?.context === 'number' ? { contextWindow: m.limit.context } : {}),
    ...(m.settings?.baseURL && m.settings?.apiKey ? { baseURL: m.settings.baseURL, apiKey: m.settings.apiKey } : {}),
    ...(m.variants?.length ? { variants: m.variants.map(v => v.id) } : {}),
  }));
}

const SwitchedSchema = z.object({}).passthrough();

/** Switches the model used by the session's subsequent turns. */
export async function switchModel(
  options: HttpOptions & { sessionId: string; providerID: string; modelID: string },
): Promise<void> {
  const base = parseLocalServiceUrl(options.baseUrl);
  const path = `api/session/${encodeURIComponent(options.sessionId)}/model`;
  const response = await serviceRequest(options, serviceHttpUrl(base, path), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: { id: options.modelID, providerID: options.providerID } }),
  });
  await parseResponseBody(response, SwitchedSchema, 'model switch');
}
