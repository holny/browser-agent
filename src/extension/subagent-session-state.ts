import type { SubagentSessionRecord } from '@src/store/types';

export interface RemoteSubagentSession {
  sessionId: string;
  directory: string;
  projectId?: string;
  busy?: boolean;
}

export class SubagentSessionError extends Error {
  constructor(
    public readonly code:
      | 'unknown-session'
      | 'identity-mismatch'
      | 'busy'
      | 'invalid-session'
      | 'invalid-directory'
      | 'http'
      | 'invalid-response',
    message: string,
  ) {
    super(message);
    this.name = 'SubagentSessionError';
  }
}

export function isAbsoluteSubagentDirectory(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^(?:\/|[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(value) &&
    !Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  );
}

const busySessions = new Map<string, { agentId: string; sessionId: string }>();

export function acquireSubagentSession(agentId: string, sessionId: string): { release: () => void } | null {
  const key = JSON.stringify([agentId, sessionId]);
  if (busySessions.has(key)) return null;
  const owner = { agentId, sessionId };
  busySessions.set(key, owner);
  return {
    release: () => {
      if (busySessions.get(key) === owner) busySessions.delete(key);
    },
  };
}

export function getBusySubagentSessions(): { agentId: string; sessionId: string }[] {
  return [...busySessions.values()].map(record => ({ ...record }));
}

export function validateSubagentSession(
  record: SubagentSessionRecord,
  remote: RemoteSubagentSession | null | undefined,
  configuredDirectory: string,
): void {
  if (!remote)
    throw new SubagentSessionError('unknown-session', 'Unknown subagent session: remote identity is unavailable');
  if (
    !isAbsoluteSubagentDirectory(configuredDirectory) ||
    !isAbsoluteSubagentDirectory(remote.directory) ||
    !isAbsoluteSubagentDirectory(record.directory)
  )
    throw new SubagentSessionError('invalid-directory', 'Subagent session requires a proven absolute directory');
  if (!record.sessionId || record.sessionId !== remote.sessionId)
    throw new SubagentSessionError('identity-mismatch', 'Subagent session ID mismatch');
  if (record.directory !== configuredDirectory || remote.directory !== record.directory)
    throw new SubagentSessionError('identity-mismatch', 'Subagent session directory mismatch');
  if (record.projectId !== undefined && record.projectId !== remote.projectId)
    throw new SubagentSessionError('identity-mismatch', 'Subagent session project identity is unknown or mismatched');
  if (remote.busy === true) throw new SubagentSessionError('busy', 'Subagent session is already running remotely');
  if (remote.busy !== false)
    throw new SubagentSessionError('invalid-response', 'Subagent session remote idle status is unproven');
}
