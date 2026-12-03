import { describe, expect, it } from 'vitest';
import { agentKeyOf, bindAgentPassword, resolveAgentPassword } from '../settings';

describe('agent credential binding', () => {
  const agent = {
    id: 'one',
    kind: 'opencode-v1' as const,
    name: 'one',
    url: 'https://example.test/',
    username: 'alice',
  };

  it('never resolves a password for another endpoint or username', () => {
    const keys = { [agentKeyOf(agent.id)]: bindAgentPassword(agent, 'secret') };
    expect(resolveAgentPassword(keys, agent)).toBe('secret');
    expect(resolveAgentPassword(keys, { ...agent, url: 'https://other.test' })).toBeUndefined();
    expect(resolveAgentPassword(keys, { ...agent, username: 'bob' })).toBeUndefined();
    expect(resolveAgentPassword({ [agentKeyOf(agent.id)]: 'legacy' }, agent)).toBeUndefined();
  });

  it.each(['opencode-v1', 'opencode-v2'] as const)('%s rejects both directions of an interleaved edit', kind => {
    const old = { ...agent, kind };
    const next = { ...old, url: 'https://new.test/api', username: 'bob' };
    const oldKeys = { [agentKeyOf(old.id)]: bindAgentPassword(old, 'old-fixture') };
    const nextKeys = { [agentKeyOf(old.id)]: bindAgentPassword(next, 'new-fixture') };
    expect(resolveAgentPassword(oldKeys, next)).toBeUndefined();
    expect(resolveAgentPassword(nextKeys, old)).toBeUndefined();
    expect(resolveAgentPassword(nextKeys, next)).toBe('new-fixture');
    expect(resolveAgentPassword(oldKeys, { ...next, url: old.url })).toBe(
      kind === 'opencode-v1' ? undefined : 'old-fixture',
    );
  });

  it('canonicalizes equivalent endpoints without broadening the binding', () => {
    const keys = { [agentKeyOf(agent.id)]: bindAgentPassword(agent, 'fixture') };
    expect(resolveAgentPassword(keys, { ...agent, url: 'https://EXAMPLE.test:443' })).toBe('fixture');
    for (const url of [
      'http://example.test',
      'https://example.test/api',
      'https://example.test?x=1',
      'https://u:p@example.test',
    ])
      expect(resolveAgentPassword(keys, { ...agent, url })).toBeUndefined();
    expect(resolveAgentPassword(keys, { ...agent, kind: 'opencode-v2' })).toBeUndefined();
  });

  it('fails closed for legacy, missing, malformed and unsupported credentials', () => {
    for (const raw of ['', 'legacy', '{}', 'null', '{', JSON.stringify({ version: 2, password: 'fixture' })])
      expect(resolveAgentPassword({ [agentKeyOf(agent.id)]: raw }, agent)).toBeUndefined();
    expect(resolveAgentPassword({}, agent)).toBeUndefined();
    expect(resolveAgentPassword({ [agentKeyOf(agent.id)]: bindAgentPassword(agent, '') }, agent)).toBe('');
  });
});
