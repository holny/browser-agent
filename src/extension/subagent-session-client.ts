import { z } from 'zod';
import { v1Headers } from '@src/opencode-v1';
import { v1Fetch } from '@src/opencode-v1/auth';
import { basicAuthorization, parseLocalServiceUrl, serviceHttpUrl } from '@src/opencode-v2';
import type { AgentConfig } from '@src/store/settings';
import { isAbsoluteSubagentDirectory, SubagentSessionError } from './subagent-session-state';
import type { RemoteSubagentSession } from './subagent-session-state';

const SessionSchema = z.object({
  id: z.string().min(1),
  directory: z.string().refine(isAbsoluteSubagentDirectory),
  projectID: z.string().min(1).optional(),
});

const V2SessionSchema = z
  .object({
    data: SessionSchema.omit({ directory: true }).extend({
      location: z.object({ directory: z.string().refine(isAbsoluteSubagentDirectory) }),
    }),
  })
  .transform(({ data }) => ({ ...data, directory: data.location.directory }));

const V1StatusSchema = z.record(z.string().min(1), z.object({ type: z.enum(['idle', 'busy', 'retry']) }));
const V2StatusSchema = z.object({
  data: z.record(z.string().min(1), z.object({ type: z.literal('running') })),
});

export async function getSubagentSession(options: {
  agent: AgentConfig;
  password?: string;
  sessionId: string;
  signal?: AbortSignal;
}): Promise<RemoteSubagentSession> {
  const { agent, sessionId } = options;
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId))
    throw new SubagentSessionError('invalid-session', 'A valid subagent session ID is required');
  if (!isAbsoluteSubagentDirectory(agent.directory))
    throw new SubagentSessionError('invalid-directory', 'An explicit absolute subagent directory is required');
  options.signal?.throwIfAborted();
  const base = parseLocalServiceUrl(agent.url);
  const v2 = agent.kind === 'opencode-v2';
  const url = serviceHttpUrl(base, `${v2 ? 'api/' : ''}session/${encodeURIComponent(sessionId)}`);
  const headers = v2
    ? new Headers({ accept: 'application/json' })
    : v1Headers({ username: agent.username, password: options.password }, { accept: 'application/json' });
  if (v2) {
    headers.set('x-opencode-directory', encodeURIComponent(agent.directory));
    if (options.password) headers.set('authorization', basicAuthorization(options.password));
  } else {
    url.searchParams.set('directory', agent.directory);
  }
  const timeout = AbortSignal.timeout(10_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const request = async (target: URL, stage: 'lookup' | 'activity'): Promise<unknown> => {
    options.signal?.throwIfAborted();
    if (signal.aborted) throw new SubagentSessionError('http', `Subagent session ${stage} request timed out`);
    let response: Response;
    try {
      response = v2
        ? await fetch(target, { method: 'GET', headers, signal, redirect: 'error' })
        : await v1Fetch(target, { method: 'GET', headers, signal });
    } catch {
      options.signal?.throwIfAborted();
      throw new SubagentSessionError('http', `Subagent session ${stage} request failed`);
    }
    if (!response.ok)
      throw new SubagentSessionError(
        stage === 'lookup' && response.status === 404 ? 'unknown-session' : 'http',
        `Subagent session ${stage} answered HTTP ${response.status}`,
      );
    try {
      const body: unknown = await response.json();
      signal.throwIfAborted();
      return body;
    } catch {
      options.signal?.throwIfAborted();
      if (signal.aborted) throw new SubagentSessionError('http', `Subagent session ${stage} request timed out`);
      throw new SubagentSessionError('invalid-response', `Subagent session ${stage} returned invalid JSON`);
    }
  };
  const body = await request(url, 'lookup');
  const schema = v2 ? V2SessionSchema : SessionSchema;
  const parsed = schema.safeParse(body);
  if (!parsed.success)
    throw new SubagentSessionError(
      'invalid-response',
      'Subagent session response has no proven ID, directory or project',
    );
  if (parsed.data.id !== sessionId)
    throw new SubagentSessionError('identity-mismatch', 'Subagent session lookup returned a different ID');
  const statusUrl = serviceHttpUrl(base, v2 ? 'api/session/active' : 'session/status');
  if (!v2) statusUrl.searchParams.set('directory', agent.directory);
  const statusBody = await request(statusUrl, 'activity');
  const status = v2
    ? V2StatusSchema.transform(({ data }) => data).safeParse(statusBody)
    : V1StatusSchema.safeParse(statusBody);
  if (!status.success)
    throw new SubagentSessionError('invalid-response', 'Subagent session activity response has no proven status map');
  const activity = Object.hasOwn(status.data, sessionId) ? status.data[sessionId] : undefined;
  return {
    sessionId: parsed.data.id,
    directory: parsed.data.directory,
    ...(parsed.data.projectID !== undefined ? { projectId: parsed.data.projectID } : {}),
    busy: activity !== undefined && activity.type !== 'idle',
  };
}
