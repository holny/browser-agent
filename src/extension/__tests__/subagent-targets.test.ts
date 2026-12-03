import { describe, expect, it } from 'vitest';
import { buildSubagentTargets } from '../subagent-targets';
import { bindAgentPassword, DEFAULT_SETTINGS } from '@src/store/settings';

const agents = [
  { id: 'v1', name: 'V1', kind: 'opencode-v1' as const, url: 'http://127.0.0.1:49910', directory: '/old' },
  { id: 'v2', name: 'V2', kind: 'opencode-v2' as const, url: 'http://127.0.0.1:4096', directory: '/other' },
];

describe('buildSubagentTargets', () => {
  it('uses the current global directory and passes the instance credential', () => {
    const targets = buildSubagentTargets(
      agents,
      { ...DEFAULT_SETTINGS, agentDirectory: '/current' },
      { 'agent:v2': bindAgentPassword(agents[1], 'test-password') },
    );
    expect(targets.map(a => a.directory)).toEqual(['/current', '/current']);
    expect(targets[1].password).toBe('test-password');
  });
  it('uses the first legacy directory for every target without modifying either agent', () => {
    const before = structuredClone(agents);
    const targets = buildSubagentTargets(agents, { ...DEFAULT_SETTINGS, subagentAgentIds: ['v2'] }, {});
    expect(targets.map(a => a.directory)).toEqual(['/old', '/old']);
    expect(agents).toEqual(before);
  });
  it('withholds a credential bound to the prior endpoint', () => {
    const changed = agents.map(agent => (agent.id === 'v2' ? { ...agent, url: 'http://127.0.0.1:49378' } : agent));
    const keys = { 'agent:v2': bindAgentPassword(agents[1], 'test-password') };
    expect(buildSubagentTargets(changed, DEFAULT_SETTINGS, keys)[1].password).toBeUndefined();
  });
  it('puts configured instances first, with all remaining instances as fallback', () => {
    const targets = buildSubagentTargets(agents, { ...DEFAULT_SETTINGS, subagentAgentIds: ['gone', 'v2'] }, {});
    expect(targets.map(a => a.id)).toEqual(['v2', 'v1']);
  });
  it('uses valid instances when all configured references were deleted', () => {
    expect(
      buildSubagentTargets(agents, { ...DEFAULT_SETTINGS, subagentAgentIds: ['gone'] }, {}).map(a => a.id),
    ).toEqual(['v1', 'v2']);
  });
});
