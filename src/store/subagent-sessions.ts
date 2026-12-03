import { db } from './db';
import { agentsStorage } from './settings';
import type { SubagentSessionRecord } from './types';

const CAPACITY = 100;

function evict(records: SubagentSessionRecord[]): void {
  const index = records.findLastIndex(record => record.status !== 'running');
  if (index < 0) throw new Error('Subagent session capacity reached: all sessions are running');
  records.splice(index, 1);
}

async function change(
  conversationId: string,
  mutate: (records: SubagentSessionRecord[]) => void,
): Promise<SubagentSessionRecord[]> {
  const database = await db();
  const snapshot = await database.get('conversations', conversationId);
  const agents = snapshot?.taskSessions ? await agentsStorage.get() : [];
  const tx = database.transaction('conversations', 'readwrite');
  try {
    const conversation = await tx.store.get(conversationId);
    if (!conversation) throw new Error(`Conversation ${conversationId} does not exist`);
    const records = [...(conversation.subagentSessions ?? [])];
    for (const [agentId, legacy] of Object.entries(conversation.taskSessions ?? {})) {
      if (records.some(record => record.agentId === agentId && record.sessionId === legacy.sessionId)) continue;
      const agent = agents.find(candidate => candidate.id === agentId);
      if (!agent) throw new Error(`Unknown legacy agent ${agentId}: session protocol cannot be proven`);
      const timestamp = Date.parse(conversation.updatedAt);
      records.push({
        ...legacy,
        agentId,
        kind: agent.kind,
        description: '',
        createdAt: Number.isFinite(timestamp) ? timestamp : 0,
        lastUsedAt: Number.isFinite(timestamp) ? timestamp : 0,
        status: 'unknown',
      });
    }
    records.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    while (records.length > CAPACITY) evict(records);
    mutate(records);
    records.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    const next = { ...conversation, subagentSessions: records };
    delete next.taskSessions;
    await tx.store.put(next);
    await tx.done;
    return records;
  } catch (error) {
    tx.abort();
    await tx.done.catch(() => undefined);
    throw error;
  }
}

export function listSubagentSessions(conversationId: string): Promise<SubagentSessionRecord[]> {
  return change(conversationId, () => undefined);
}

export async function upsertSubagentSession(conversationId: string, record: SubagentSessionRecord): Promise<void> {
  await change(conversationId, records => {
    const index = records.findIndex(
      existing => existing.agentId === record.agentId && existing.sessionId === record.sessionId,
    );
    if (index >= 0) {
      assertIdentity(records[index], record);
      records[index] = { ...records[index], ...record };
    } else {
      while (records.length >= CAPACITY) evict(records);
      records.push({ ...record });
    }
  });
}

function assertIdentity(record: SubagentSessionRecord, patch: Partial<SubagentSessionRecord>): void {
  for (const key of ['sessionId', 'agentId', 'kind', 'directory', 'projectId', 'createdAt'] as const) {
    if (key in patch && patch[key] !== record[key] && !(key === 'projectId' && record.projectId === undefined))
      throw new Error(`Subagent session identity mismatch: ${key}`);
  }
}

export async function updateSubagentSession(
  conversationId: string,
  sessionId: string,
  patch: Partial<SubagentSessionRecord>,
): Promise<void> {
  await change(conversationId, records => {
    const matches = records.filter(record => record.sessionId === sessionId);
    if (matches.length !== 1) throw new Error(`Unknown or ambiguous subagent session: ${sessionId}`);
    const record = matches[0];
    assertIdentity(record, patch);
    Object.assign(record, patch);
  });
}
