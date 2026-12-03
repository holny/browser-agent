import { effectiveAgentDirectory, resolveAgentPassword } from '@src/store/settings';
import type { AgentConfig, Settings } from '@src/store/settings';

export interface SubagentTarget extends AgentConfig {
  password?: string;
}

export function buildSubagentTargets(
  agents: AgentConfig[],
  settings: Pick<Settings, 'agentDirectory' | 'subagentAgentIds'>,
  keys: Record<string, string>,
): SubagentTarget[] {
  const ordered = [...(settings.subagentAgentIds ?? []), ...agents.map(agent => agent.id)];
  const directory = effectiveAgentDirectory(settings, agents);
  const seen = new Set<string>();
  return ordered.flatMap(id => {
    if (seen.has(id)) return [];
    seen.add(id);
    const agent = agents.find(item => item.id === id);
    if (!agent) return [];
    const password = resolveAgentPassword(keys, agent);
    return [
      { ...agent, directory, ...(password ? { password } : {}) },
    ];
  });
}
