import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeDb, db } from '../db';
import { createConversation, getConversation, updateConversation } from '../conversations';
import { listSubagentSessions, updateSubagentSession, upsertSubagentSession } from '../subagent-sessions';
import type { SubagentSessionRecord } from '../types';

vi.mock('../settings', () => ({
  agentsStorage: { get: async () => [{ id: 'agent', kind: 'opencode-v2' }] },
}));

const record = (n: number, status: SubagentSessionRecord['status'] = 'idle'): SubagentSessionRecord => ({
  sessionId: `ses_${n}`,
  agentId: 'agent',
  kind: 'opencode-v2',
  directory: '/work',
  description: `Task ${n}`,
  createdAt: n,
  lastUsedAt: n,
  status,
});

afterEach(async () => {
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

describe('subagent session catalogue', () => {
  it('merges parallel inserts and patches without losing conversation fields', async () => {
    const c = await createConversation({ mode: 'ask', title: 'Keep me' });
    await Promise.all(Array.from({ length: 30 }, (_, n) => upsertSubagentSession(c.id, record(n))));
    await Promise.all([
      updateSubagentSession(c.id, 'ses_0', { description: 'Changed' }),
      updateSubagentSession(c.id, 'ses_0', { status: 'interrupted', lastUsedAt: 40 }),
      updateConversation(c.id, { title: 'New title' }),
    ]);
    const records = await listSubagentSessions(c.id);
    expect(records).toHaveLength(30);
    expect(records[0]).toMatchObject({ sessionId: 'ses_0', description: 'Changed', status: 'interrupted' });
    expect((await getConversation(c.id))?.title).toBe('New title');
  });

  it('evicts the least recently used nonrunning session and preserves running sessions', async () => {
    const c = await createConversation({ mode: 'ask' });
    await Promise.all(
      Array.from({ length: 100 }, (_, n) => upsertSubagentSession(c.id, record(n, n === 0 ? 'running' : 'idle'))),
    );
    await upsertSubagentSession(c.id, record(100));
    const records = await listSubagentSessions(c.id);
    expect(records).toHaveLength(100);
    expect(records.map(r => r.lastUsedAt)).toEqual([100, ...Array.from({ length: 98 }, (_, n) => 99 - n), 0]);
    expect(records.some(r => r.sessionId === 'ses_1')).toBe(false);
    expect(records.at(-1)?.status).toBe('running');
  });

  it('rejects overflow when all existing records are running without changing storage', async () => {
    const c = await createConversation({ mode: 'ask' });
    await Promise.all(Array.from({ length: 100 }, (_, n) => upsertSubagentSession(c.id, record(n, 'running'))));
    await expect(upsertSubagentSession(c.id, record(100))).rejects.toThrow(/running|capacity/i);
    expect(await listSubagentSessions(c.id)).toHaveLength(100);
    await updateSubagentSession(c.id, 'ses_0', { status: 'idle' });
    await upsertSubagentSession(c.id, record(100));
    expect((await listSubagentSessions(c.id)).some(r => r.sessionId === 'ses_0')).toBe(false);
  });

  it('migrates legacy records once, retaining instance and directory and deleting the stored map', async () => {
    const c = await createConversation({ mode: 'ask' });
    await updateConversation(c.id, { taskSessions: { agent: { sessionId: 'legacy', directory: '/old' } } });
    const sessions = await listSubagentSessions(c.id);
    expect(sessions).toEqual([
      expect.objectContaining({
        sessionId: 'legacy',
        agentId: 'agent',
        kind: 'opencode-v2',
        directory: '/old',
        status: 'unknown',
      }),
    ]);
    expect(sessions[0].url).toBeUndefined();
    expect((await (await db()).get('conversations', c.id))?.taskSessions).toBeUndefined();
    expect(await listSubagentSessions(c.id)).toEqual(sessions);
  });

  it('does not overwrite a new record with legacy data', async () => {
    const c = await createConversation({ mode: 'ask' });
    await updateConversation(c.id, {
      taskSessions: { agent: { sessionId: 'ses_1', directory: '/old' } },
      subagentSessions: [record(1)],
    });
    expect(await listSubagentSessions(c.id)).toEqual([record(1)]);
  });

  it('rejects unknown sessions, missing conversations and identity-changing patches', async () => {
    const c = await createConversation({ mode: 'ask' });
    await expect(updateSubagentSession(c.id, 'missing', {})).rejects.toThrow(/unknown/i);
    await expect(upsertSubagentSession('missing', record(1))).rejects.toThrow(/conversation/i);
    await expect(listSubagentSessions('missing')).rejects.toThrow(/conversation/i);
    await upsertSubagentSession(c.id, record(1));
    await expect(updateSubagentSession(c.id, 'ses_1', { agentId: 'other' })).rejects.toThrow(/identity/i);
    await expect(updateSubagentSession(c.id, 'ses_1', { directory: '/other' })).rejects.toThrow(/identity/i);
  });

  it('fails closed for a legacy instance with no known protocol without deleting its data', async () => {
    const c = await createConversation({ mode: 'ask' });
    await updateConversation(c.id, { taskSessions: { deleted: { sessionId: 'legacy', directory: '/old' } } });
    await expect(listSubagentSessions(c.id)).rejects.toThrow(/unknown.*agent|protocol/i);
    expect((await getConversation(c.id))?.taskSessions).toBeDefined();
  });

  it('merges concurrent migration and inserts and persists sorted records', async () => {
    const c = await createConversation({ mode: 'ask' });
    await updateConversation(c.id, { taskSessions: { agent: { sessionId: 'legacy', directory: '/old' } } });
    await Promise.all(Array.from({ length: 10 }, (_, n) => upsertSubagentSession(c.id, record(n))));
    const records = await listSubagentSessions(c.id);
    expect(records).toHaveLength(11);
    expect(records.filter(r => r.sessionId === 'legacy')).toHaveLength(1);
    expect((await getConversation(c.id))?.subagentSessions).toEqual(records);
    expect((await getConversation(c.id))?.taskSessions).toBeUndefined();
  });

  it('keeps distinct instances and refuses an ambiguous session-only patch', async () => {
    const c = await createConversation({ mode: 'ask' });
    await upsertSubagentSession(c.id, record(1));
    await upsertSubagentSession(c.id, { ...record(1), agentId: 'other' });
    expect(await listSubagentSessions(c.id)).toHaveLength(2);
    await expect(updateSubagentSession(c.id, 'ses_1', { status: 'running' })).rejects.toThrow(/ambiguous/i);
    expect((await listSubagentSessions(c.id)).every(r => r.status === 'idle')).toBe(true);
  });
});
