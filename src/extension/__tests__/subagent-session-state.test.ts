import { describe, expect, it } from 'vitest';
import { acquireSubagentSession, getBusySubagentSessions, validateSubagentSession } from '../subagent-session-state';
import type { SubagentSessionRecord } from '@src/store/types';

const record: SubagentSessionRecord = {
  sessionId: 'ses_1',
  agentId: 'agent',
  kind: 'opencode-v2',
  directory: '/work',
  projectId: 'project',
  description: 'Task',
  createdAt: 0,
  lastUsedAt: 0,
  status: 'idle',
  url: 'http://localhost:1111',
};

describe('subagent session leases', () => {
  it('excludes the same instance and session synchronously and releases idempotently', () => {
    const lease = acquireSubagentSession('agent', 'ses_1');
    expect(lease).not.toBeNull();
    expect(acquireSubagentSession('agent', 'ses_1')).toBeNull();
    expect(getBusySubagentSessions()).toEqual([{ agentId: 'agent', sessionId: 'ses_1' }]);
    getBusySubagentSessions()[0].agentId = 'modified';
    expect(getBusySubagentSessions()[0].agentId).toBe('agent');
    lease?.release();
    const next = acquireSubagentSession('agent', 'ses_1');
    lease?.release();
    expect(acquireSubagentSession('agent', 'ses_1')).toBeNull();
    next?.release();
    expect(getBusySubagentSessions()).toEqual([]);
  });

  it('does not conflate different instances or ambiguous string keys', () => {
    const leases = [
      acquireSubagentSession('a:b', 'c'),
      acquireSubagentSession('a', 'b:c'),
      acquireSubagentSession('other', 'c'),
    ];
    expect(leases.every(Boolean)).toBe(true);
    leases.forEach(lease => lease?.release());
  });
});

describe('subagent session validation', () => {
  it('accepts proven identity without relying on the historical URL', () => {
    expect(() =>
      validateSubagentSession(
        record,
        { sessionId: 'ses_1', directory: '/work', projectId: 'project', busy: false },
        '/work',
      ),
    ).not.toThrow();
    expect(() =>
      validateSubagentSession(
        { ...record, projectId: undefined, url: undefined },
        { sessionId: 'ses_1', directory: '/work', busy: false },
        '/work',
      ),
    ).not.toThrow();
  });

  it.each([
    undefined,
    { sessionId: 'other', directory: '/work', projectId: 'project' },
    { sessionId: 'ses_1', directory: '/other', projectId: 'project' },
    { sessionId: 'ses_1', directory: '/work' },
    { sessionId: 'ses_1', directory: '/work', projectId: 'other' },
    { sessionId: 'ses_1', directory: '/work', projectId: 'project', busy: true },
    { sessionId: 'ses_1', directory: '/work', projectId: 'project' },
  ])('rejects unknown, mismatched or remotely busy sessions: %j', remote => {
    expect(() => validateSubagentSession(record, remote, '/work')).toThrow();
  });

  it('rejects changed configured directories and invalid absolute directories', () => {
    const remote = { sessionId: 'ses_1', directory: '/work', projectId: 'project' };
    expect(() => validateSubagentSession(record, remote, '/other')).toThrow(/directory/i);
    expect(() =>
      validateSubagentSession({ ...record, directory: 'relative' }, { ...remote, directory: 'relative' }, 'relative'),
    ).toThrow(/directory/i);
  });
});
