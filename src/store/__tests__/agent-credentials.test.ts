import { afterEach, expect, it, vi } from 'vitest';
import {
  AGENTS_STORAGE_KEY,
  AGENT_KEYS_STORAGE_KEY,
  agentKeyOf,
  agentKeysStorage,
  agentsStorage,
  bindAgentPassword,
  migrateLegacyAgentPasswords,
  planLegacyAgentPasswords,
  resolveAgentPassword,
  saveAgent,
} from '../settings';

afterEach(() => vi.restoreAllMocks());

interface MemoryArea {
  values: Map<string, unknown>;
  gets: number;
}

function memoryStorage(initial: Record<string, unknown>): {
  area: MemoryArea;
  chrome: { storage: { local: unknown } };
} {
  const area: MemoryArea = { values: new Map(Object.entries(initial)), gets: 0 };
  const chrome = {
    storage: {
      local: {
        get: async (keys: string[]) => {
          area.gets += 1;
          const out: Record<string, unknown> = {};
          for (const key of keys) if (area.values.has(key)) out[key] = area.values.get(key);
          return out;
        },
        set: async (values: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(values)) area.values.set(key, value);
        },
      },
    },
  };
  return { area, chrome };
}

it('persists credentials under the final draft ID before publishing new or edited agents', async () => {
  const config = {
    id: 'draft-final',
    kind: 'opencode-v1' as const,
    name: 'V1',
    url: 'http://localhost:4096',
    username: '用户',
  };
  const calls: string[] = [];
  vi.spyOn(agentKeysStorage, 'set').mockImplementation(async update => {
    expect(typeof update).toBe('function');
    const keys = typeof update === 'function' ? await update({}) : update;
    expect(resolveAgentPassword(keys, config)).toBe(' 密码🔐 ');
    calls.push('keys');
  });
  vi.spyOn(agentsStorage, 'set').mockImplementation(async update => {
    expect(calls).toEqual(['keys']);
    const list = typeof update === 'function' ? await update([]) : update;
    expect(list).toEqual([config]);
    if (typeof update === 'function') {
      const edited = await update([{ ...config, name: 'Previous name' }]);
      expect(edited).toEqual([config]);
    }
    calls.push('agents');
  });
  await saveAgent(config, ' 密码🔐 ');
  expect(calls).toEqual(['keys', 'agents']);
});

it('does not publish an agent if its credential write fails', async () => {
  vi.spyOn(agentKeysStorage, 'set').mockRejectedValue(new Error('storage unavailable'));
  const publish = vi.spyOn(agentsStorage, 'set');
  await expect(
    saveAgent({ id: 'failed', kind: 'opencode-v2', name: 'V2', url: 'http://localhost:4096' }, 'fixture'),
  ).rejects.toThrow('storage unavailable');
  expect(publish).not.toHaveBeenCalled();
});

it('preserves the existing credential binding when the target changes without a new password', async () => {
  const config = { id: 'edited', kind: 'opencode-v1' as const, name: 'V1', url: 'http://localhost:4097' };
  const writeKeys = vi.spyOn(agentKeysStorage, 'set');
  vi.spyOn(agentsStorage, 'set').mockResolvedValue();
  await saveAgent(config, undefined);
  expect(writeKeys).not.toHaveBeenCalled();
});

const v1Agent = { id: 'legacy-v1', kind: 'opencode-v1' as const, name: 'V1', url: 'http://127.0.0.1:49910' };
const v2Agent = { id: 'legacy-v2', kind: 'opencode-v2' as const, name: 'V2', url: 'http://127.0.0.1:4096' };

it('binds a legacy plain password to the agent it is stored under', () => {
  const keys = { [agentKeyOf('legacy-v1')]: 'plain-password' };
  const next = planLegacyAgentPasswords([v1Agent], keys);
  expect(next).not.toBeNull();
  expect(resolveAgentPassword(next!, v1Agent)).toBe('plain-password');
  expect(resolveAgentPassword(keys, v1Agent)).toBeUndefined();
});

it('keeps already-bound envelopes and unrelated keys untouched', () => {
  const bound = bindAgentPassword(v2Agent, ' 密码🔐 ');
  const keys = {
    [agentKeyOf('legacy-v2')]: bound,
    'agent:legacy-v1': 'plain-password',
    'other-key': 'value',
  };
  const next = planLegacyAgentPasswords([v1Agent, v2Agent], keys);
  expect(next![agentKeyOf('legacy-v2')]).toBe(bound);
  expect(next!['other-key']).toBe('value');
  expect(resolveAgentPassword(next!, v2Agent)).toBe(' 密码🔐 ');
});

it('drops a legacy password whose agent is gone or has an unusable target', () => {
  const unusable = { id: 'gone', kind: 'opencode-v1' as const, name: 'V1', url: 'not a url' };
  const keys = {
    [agentKeyOf('deleted-agent')]: 'floating',
    [agentKeyOf('gone')]: 'bad target',
  };
  const next = planLegacyAgentPasswords([unusable], keys);
  expect(next).not.toBeNull();
  expect(next![agentKeyOf('deleted-agent')]).toBeUndefined();
  expect(next![agentKeyOf('gone')]).toBeUndefined();
});

it('returns null when there is nothing to migrate', () => {
  expect(planLegacyAgentPasswords([v1Agent], {})).toBeNull();
  expect(planLegacyAgentPasswords([], { [agentKeyOf('legacy-v2')]: bindAgentPassword(v2Agent, 'p') })).toBeNull();
});

it('migrates legacy passwords through an atomic snapshot and reports the count', async () => {
  const chrome = memoryStorage({
    [AGENTS_STORAGE_KEY]: [v1Agent, v2Agent],
    [AGENT_KEYS_STORAGE_KEY]: {
      [agentKeyOf('legacy-v1')]: 'pw-one',
      [agentKeyOf('legacy-v2')]: 'pw-two',
    },
  });
  vi.stubGlobal('chrome', chrome.chrome);
  const migrated = await migrateLegacyAgentPasswords();
  expect(migrated).toBe(2);
  const keys = chrome.area.values.get(AGENT_KEYS_STORAGE_KEY) as Record<string, string>;
  expect(resolveAgentPassword(keys, v1Agent)).toBe('pw-one');
  expect(resolveAgentPassword(keys, v2Agent)).toBe('pw-two');
  vi.unstubAllGlobals();
});

it('binds to the fresh agent record when the target changes between the two reads', async () => {
  const moved = { ...v1Agent, url: 'http://127.0.0.1:49911' };
  const area = new Map<string, unknown>([
    [AGENTS_STORAGE_KEY, [v1Agent]],
    [AGENT_KEYS_STORAGE_KEY, { [agentKeyOf('legacy-v1')]: 'pw-one' }],
  ]);
  let reads = 0;
  const chrome = {
    storage: {
      local: {
        get: async (keys: string[]) => {
          reads += 1;
          const out: Record<string, unknown> = {};
          for (const key of keys) if (area.has(key)) out[key] = area.get(key);
          return out;
        },
        set: async (values: Record<string, unknown>) => {
          if (reads <= 2) throw new Error('set must not run before the fresh read');
          for (const [key, value] of Object.entries(values)) area.set(key, value);
        },
      },
    },
  };
  const originalGet = (chrome.storage.local as { get: unknown }).get as (
    keys: string[],
  ) => Promise<Record<string, unknown>>;
  (chrome.storage.local as { get: unknown }).get = async (keys: string[]) => {
    const out = await originalGet(keys);
    if (reads === 1) area.set(AGENTS_STORAGE_KEY, [moved]);
    return out;
  };
  vi.stubGlobal('chrome', chrome);
  const migrated = await migrateLegacyAgentPasswords();
  expect(migrated).toBe(1);
  const keys = area.get(AGENT_KEYS_STORAGE_KEY) as Record<string, string>;
  expect(resolveAgentPassword(keys, moved)).toBe('pw-one');
  expect(resolveAgentPassword(keys, v1Agent)).toBeUndefined();
  vi.unstubAllGlobals();
});

it('gives up without writing when storage keeps changing underneath the migration', async () => {
  const area = new Map<string, unknown>([
    [AGENTS_STORAGE_KEY, [v1Agent]],
    [AGENT_KEYS_STORAGE_KEY, { [agentKeyOf('legacy-v1')]: 'pw-one' }],
  ]);
  let reads = 0;
  const chrome = {
    storage: {
      local: {
        get: async (keys: string[]) => {
          reads += 1;
          const out: Record<string, unknown> = {};
          for (const key of keys) if (area.has(key)) out[key] = area.get(key);
          return out;
        },
        set: async () => {
          throw new Error('set must not run while the state keeps changing');
        },
      },
    },
  };
  const originalGet = (chrome.storage.local as { get: unknown }).get as (
    keys: string[],
  ) => Promise<Record<string, unknown>>;
  (chrome.storage.local as { get: unknown }).get = async (keys: string[]) => {
    const out = await originalGet(keys);
    area.set(AGENT_KEYS_STORAGE_KEY, { [agentKeyOf('legacy-v1')]: `pw-${reads}` });
    return out;
  };
  vi.stubGlobal('chrome', chrome);
  expect(await migrateLegacyAgentPasswords()).toBe(0);
  expect((area.get(AGENT_KEYS_STORAGE_KEY) as Record<string, string>)[agentKeyOf('legacy-v1')]).toBe('pw-6');
  vi.unstubAllGlobals();
});
