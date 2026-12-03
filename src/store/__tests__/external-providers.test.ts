// 外置模型 → 内置 provider 合成的单测：三元组去重、幂等合并、V1/V2 两路。
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** 内存版 chrome.storage.local：store 测试的可持久化后备（否则 get() 会用 fallback 覆盖缓存）。 */
function fakeChromeStorage() {
  const data: Record<string, unknown> = {};
  return {
    onChanged: { addListener: vi.fn() },
    get: async (keys: string[]) => Object.fromEntries(keys.filter(k => k in data).map(k => [k, data[k]])),
    set: async (items: Record<string, unknown>) => {
      Object.assign(data, items);
    },
  };
}

const state = vi.hoisted(() => ({
  v2Models: [] as Array<Record<string, unknown>>,
  v1Providers: [] as Array<Record<string, unknown>>,
}));

vi.mock('@src/opencode-v2', () => ({
  listModels: vi.fn(async () => state.v2Models),
}));
vi.mock('@src/opencode-v1', () => ({
  listProviders: vi.fn(async () => state.v1Providers),
}));

import { loadAllExternalProviders, loadExternalProviders } from '../external-providers';
import { listProviders } from '@src/opencode-v1';
import {
  agentKeysStorage,
  agentKeyOf,
  bindAgentPassword,
  agentsStorage,
  DEFAULT_SETTINGS,
  keysStorage,
  modelProviderName,
  providersStorage,
  resolveProviderApiKey,
  settingsStorage,
  type AgentConfig,
  selectableModels,
} from '../settings';

const agent: AgentConfig = {
  id: 'a1',
  kind: 'opencode-v2',
  name: 'OpenCode V2',
  url: 'http://127.0.0.1:4096',
  directory: '/tmp/proj',
};

beforeEach(async () => {
  vi.stubGlobal('chrome', { storage: { local: fakeChromeStorage() } });
  state.v2Models = [];
  state.v1Providers = [];
  vi.clearAllMocks();
  await providersStorage.set([]);
  await keysStorage.set({});
  await agentsStorage.set([]);
  // storage 持久化是异步的：等一拍，确保上一测试的延迟写不串到本测试。
  await new Promise(r => setTimeout(r, 5));
});

describe('loadExternalProviders', () => {
  it('uses the global directory for V1 imports rather than a stale agent directory', async () => {
    await settingsStorage.set({ ...DEFAULT_SETTINGS, agentDirectory: '/global-project' });
    await agentsStorage.set([{ ...agent, kind: 'opencode-v1' }]);
    await loadAllExternalProviders();
    expect(listProviders).toHaveBeenCalledWith(expect.objectContaining({ directory: '/global-project' }));
  });
  it('imports V1 per-model destinations and binds credentials to the endpoint', async () => {
    state.v1Providers = [
      {
        id: 'fixture-provider',
        apiKey: 'synthetic-model-key',
        models: [
          { id: 'public', apiId: 'wire-model', baseURL: 'https://proxy.invalid/v1' },
          { id: 'other', baseURL: 'https://other.invalid/v1' },
        ],
      },
    ];
    const result = await loadExternalProviders({ ...agent, kind: 'opencode-v1' });
    expect(result.models).toBe(2);
    const providers = await providersStorage.get();
    expect(providers.map(p => p.baseUrl)).toEqual(['https://proxy.invalid/v1', 'https://other.invalid/v1']);
    expect(providers[0].models[0].name).toBe('wire-model');
    expect(JSON.stringify(providers)).not.toContain('synthetic-model-key');
    const envelope = (await keysStorage.get())[providers[0].id];
    expect(JSON.parse(envelope.slice('provider-key:'.length))).toEqual(
      expect.objectContaining({ version: 1, apiKey: 'synthetic-model-key' }),
    );
    expect(selectableModels(providers, await keysStorage.get())).toHaveLength(2);
  });
  it('reports matched model names again without changing stored data', async () => {
    state.v2Models = [
      { providerID: 'source', baseURL: 'https://fixture.invalid/v1', apiKey: 'fixture-key', modelID: 'one' },
    ];
    await loadExternalProviders(agent);
    const before = structuredClone(await providersStorage.get());
    const result = await loadExternalProviders(agent);
    expect(result).toEqual({ providers: 0, models: 0, modelNames: ['one'] });
    expect(await providersStorage.get()).toEqual(before);
  });

  it('does not import a V1 provider key without an authenticated endpoint', async () => {
    state.v1Providers = [{ id: 'source', key: 'synthetic-key', models: [{ id: 'one' }] }];
    expect(await loadExternalProviders({ ...agent, kind: 'opencode-v1' })).toEqual({
      providers: 0,
      models: 0,
      modelNames: [],
    });
    expect(await providersStorage.get()).toEqual([]);
    expect(await keysStorage.get()).toEqual({});
  });

  it.each(['opencode-v1', 'opencode-v2'] as const)(
    '%s upgrades matching legacy keys on every original id without changing selected references',
    async kind => {
      state.v1Providers = [
        { id: 'source', baseURL: 'https://FIXTURE.invalid:443/v1', apiKey: 'upgrade-key', models: [{ id: 'one' }] },
      ];
      state.v2Models = [
        { providerID: 'source', baseURL: 'https://FIXTURE.invalid:443/v1', apiKey: 'upgrade-key', modelID: 'one' },
      ];
      const original = {
        id: 'ext-12345678',
        kind: 'openai-compatible' as const,
        name: 'Renamed',
        baseUrl: 'https://fixture.invalid/v1',
        models: [{ name: 'one', overrides: { vision: true } }],
      };
      const alias = { ...original, id: 'ext-87654321' };
      await providersStorage.set([original, alias]);
      await keysStorage.set({ [original.id]: 'upgrade-key', [alias.id]: 'upgrade-key' });
      const ref = { providerId: original.id, model: 'one' };
      await settingsStorage.set({ ...DEFAULT_SETTINGS, defaultModel: ref });
      const result = await loadExternalProviders({ ...agent, kind });
      expect(result.providers).toBe(0);
      const saved = await providersStorage.get();
      expect(saved.map(p => p.id)).toEqual([original.id, alias.id]);
      expect(saved[0].models[0].overrides).toEqual({ vision: true });
      for (const provider of saved) {
        expect((await keysStorage.get())[provider.id]).toMatch(/^provider-key:/);
        expect(resolveProviderApiKey(await keysStorage.get(), provider)).toBe('upgrade-key');
      }
      expect((await settingsStorage.get()).defaultModel).toEqual(ref);
      expect(selectableModels(saved, await keysStorage.get(), ref)[0].provider.id).toBe(original.id);
    },
  );

  it('never upgrades a legacy imported key by trusting its currently edited address', async () => {
    state.v2Models = [
      { providerID: 'source', modelID: 'one', baseURL: 'https://fixture.invalid/v1', apiKey: 'synthetic-legacy-key' },
    ];
    await loadExternalProviders(agent);
    const [original] = await providersStorage.get();
    const edited = { ...original, baseUrl: 'https://other.invalid/v1' };
    await providersStorage.set([edited]);
    await keysStorage.set({ [original.id]: 'synthetic-legacy-key' });
    await loadExternalProviders(agent);
    const saved = await providersStorage.get();
    expect(saved[0]).toEqual(edited);
    expect((await keysStorage.get())[original.id]).toBe('synthetic-legacy-key');
    const awaitKeys = await keysStorage.get();
    expect(() => resolveProviderApiKey(awaitKeys, edited)).toThrow(/not trusted/i);
    expect(resolveProviderApiKey(awaitKeys, saved[1])).toBe('synthetic-legacy-key');
    expect(saved[1].baseUrl).toBe(original.baseUrl);
  });

  it.each(['opencode-v1', 'opencode-v2'] as const)(
    '%s binds imported credentials before publishing a provider',
    async kind => {
      state.v1Providers = [
        {
          id: 'source',
          baseURL: 'https://fixture.invalid/v1',
          apiKey: 'synthetic-import-key',
          models: [{ id: 'one' }],
        },
      ];
      state.v2Models = [
        { providerID: 'source', baseURL: 'https://fixture.invalid/v1', apiKey: 'synthetic-import-key', modelID: 'one' },
      ];
      await loadExternalProviders({ ...agent, kind });
      const [saved] = await providersStorage.get();
      const keys = await keysStorage.get();
      expect(keys[saved.id]).not.toBe('synthetic-import-key');
      expect(resolveProviderApiKey(keys, saved)).toBe('synthetic-import-key');
      expect(() => resolveProviderApiKey(keys, { ...saved, baseUrl: 'https://other.invalid/v1' })).toThrow(
        /not trusted/i,
      );
    },
  );

  it('keeps exact URLs, credentials and wire model IDs distinct even with identical display names', async () => {
    state.v2Models = [
      {
        providerID: 'source',
        modelID: 'one',
        name: 'Same label',
        baseURL: 'https://fixture.invalid/v1',
        apiKey: 'fixture-key',
      },
      {
        providerID: 'source',
        modelID: 'two',
        name: 'Same label',
        baseURL: 'https://fixture.invalid/v1',
        apiKey: 'fixture-key',
      },
      {
        providerID: 'source',
        modelID: 'one',
        name: 'Same label',
        baseURL: 'https://fixture.invalid/v1/',
        apiKey: 'fixture-key',
      },
      {
        providerID: 'source',
        modelID: 'one',
        name: 'Same label',
        baseURL: 'https://fixture.invalid/v1',
        apiKey: 'different',
      },
    ];
    await loadExternalProviders(agent);
    const providers = await providersStorage.get();
    expect(providers).toHaveLength(3);
    expect(selectableModels(providers, await keysStorage.get())).toHaveLength(4);
  });

  it('deduplicates persisted aliases offline after module restart without migrating references or metadata', async () => {
    const first = {
      id: 'manual',
      kind: 'openai-compatible' as const,
      name: 'Edited',
      baseUrl: 'https://fixture.invalid',
      models: [{ name: 'one', overrides: { contextWindow: 32768 } }],
    };
    const alias = { ...first, id: 'historical', name: 'Old import' };
    await providersStorage.set([first, alias]);
    await keysStorage.set({ manual: 'fixture-key', historical: 'fixture-key' });
    const ref = { providerId: alias.id, model: 'one' };
    await settingsStorage.set({ ...DEFAULT_SETTINGS, defaultModel: ref });
    vi.resetModules();
    const restarted = await import('../settings');
    const persisted = await restarted.providersStorage.get();
    expect(
      restarted.selectableModels(persisted, await restarted.keysStorage.get(), ref).map(m => m.provider.id),
    ).toEqual(['historical']);
    expect(persisted).toEqual([first, alias]);
    expect((await restarted.settingsStorage.get()).defaultModel).toEqual(ref);
  });

  it.each(['opencode-v1', 'opencode-v2'] as const)(
    '%s reuses renamed manual connections without changing records',
    async kind => {
      const manual = {
        id: 'manual',
        name: 'Renamed',
        kind: 'openai-compatible' as const,
        baseUrl: 'https://fixture.invalid',
        models: [{ name: 'one', overrides: { vision: true } }],
      };
      await providersStorage.set([manual]);
      await keysStorage.set({ manual: 'fixture-key' });
      state.v1Providers = [
        { id: 'source', baseURL: manual.baseUrl, apiKey: 'fixture-key', models: [{ id: 'one' }, { id: 'two' }] },
      ];
      state.v2Models = ['one', 'two'].map(modelID => ({
        providerID: 'source',
        modelID,
        baseURL: manual.baseUrl,
        apiKey: 'fixture-key',
      }));
      const result = await loadExternalProviders({ ...agent, kind });
      expect(result).toMatchObject({ providers: 0, models: 1 });
      const [saved] = await providersStorage.get();
      expect(saved.id).toBe('manual');
      expect(saved.name).toBe('Renamed');
      expect(saved.models[0]).toEqual(manual.models[0]);
      expect((await loadExternalProviders({ ...agent, kind })).models).toBe(0);
    },
  );

  it('serializes concurrent cross-version imports without losing models', async () => {
    state.v1Providers = [
      { id: 'first', baseURL: 'https://fixture.invalid', apiKey: 'fixture-key', models: [{ id: 'one' }] },
    ];
    state.v2Models = [
      { providerID: 'second', baseURL: 'https://fixture.invalid', apiKey: 'fixture-key', modelID: 'two' },
    ];
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        loadExternalProviders({ ...agent, kind: i % 2 ? 'opencode-v1' : 'opencode-v2' }),
      ),
    );
    const saved = await providersStorage.get();
    expect(saved).toHaveLength(1);
    expect(saved[0].models.map(m => m.name).sort()).toEqual(['one', 'two']);
  });

  it('projects historical duplicates without deleting aliases, credentials or preferred selections', () => {
    const first = {
      id: 'first',
      name: 'Renamed',
      kind: 'openai-compatible' as const,
      baseUrl: 'https://fixture.invalid',
      models: [{ name: 'one' }, { name: 'one', overrides: { vision: true } }, { name: 'two' }],
    };
    const providers = [
      first,
      { ...first, id: 'alias' },
      { ...first, id: 'other-key' },
      { ...first, id: 'other-url', baseUrl: 'https://other.invalid' },
    ];
    const keys = { first: 'fixture-key', alias: 'fixture-key', 'other-key': 'different', 'other-url': 'fixture-key' };
    const before = structuredClone(providers);
    const visible = selectableModels(providers, keys, { providerId: 'alias', model: 'one' });
    expect(visible.map(({ provider, model }) => [provider.id, model.name])).toEqual([
      ['alias', 'one'],
      ['first', 'two'],
      ['other-key', 'one'],
      ['other-key', 'two'],
      ['other-url', 'one'],
      ['other-url', 'two'],
    ]);
    expect(providers).toEqual(before);
    expect(selectableModels(providers, {}).filter(m => m.model.name === 'one')).toHaveLength(4);
    const protocolAlias = { ...first, id: 'protocol-alias', kind: 'openai' as const };
    expect(
      selectableModels([first, protocolAlias], { first: 'fixture-key', 'protocol-alias': 'fixture-key' }),
    ).toHaveLength(4);
    expect(
      selectableModels(
        [first, protocolAlias],
        { first: 'fixture-key', 'protocol-alias': 'fixture-key' },
        { providerId: 'protocol-alias', model: 'one' },
      ).find(entry => entry.provider.id === 'protocol-alias')?.provider.kind,
    ).toBe('openai');
  });

  it('uses the service credential store for V1 imports, not the provider API key store', async () => {
    await agentKeysStorage.set({
      [agentKeyOf(agent.id)]: bindAgentPassword({ ...agent, kind: 'opencode-v1', username: '用户' }, 'service-fixture'),
    });
    const { listProviders } = await import('@src/opencode-v1');
    await loadExternalProviders({ ...agent, kind: 'opencode-v1', username: '用户' });
    expect(listProviders).toHaveBeenCalledWith(
      expect.objectContaining({ password: 'service-fixture', username: '用户' }),
    );
    expect(await keysStorage.get()).toEqual({});
  });
  it.each(['opencode-v1', 'opencode-v2'] as const)(
    '%s keeps legacy stored names intact while displaying only the provider offline and after restart',
    async kind => {
      state.v1Providers = [
        { id: 'source', baseURL: 'https://fixture.invalid/v1', apiKey: 'fixture-key', models: [{ id: 'model' }] },
      ];
      state.v2Models = [
        { providerID: 'source', baseURL: 'https://fixture.invalid/v1', apiKey: 'fixture-key', modelID: 'model' },
      ];
      await loadExternalProviders({ ...agent, kind });
      const [created] = await providersStorage.get();
      const legacy = { ...created, name: 'source · fixture.invalid' };
      delete legacy.externalName;
      legacy.models = legacy.models.map(({ externalProviderName: _unused, ...m }) => m);
      await providersStorage.set([legacy]);
      const selection = { providerId: legacy.id, model: 'model' };
      await settingsStorage.set({ ...DEFAULT_SETTINGS, defaultModel: selection });
      await loadAllExternalProviders();
      expect(modelProviderName((await providersStorage.get())[0])).toBe('source');
      expect(await providersStorage.get()).toEqual([legacy]);
      await loadExternalProviders({ ...agent, kind });
      expect(modelProviderName((await providersStorage.get())[0])).toBe('source');
      expect((await providersStorage.get())[0].name).toBe(legacy.name);
      expect((await settingsStorage.get()).defaultModel).toEqual(selection);
      expect(resolveProviderApiKey(await keysStorage.get(), legacy)).toBe('fixture-key');
      vi.resetModules();
      const restarted = await import('../settings');
      const [persisted] = await restarted.providersStorage.get();
      expect(restarted.modelProviderName(persisted)).toBe('source');
      expect(persisted.baseUrl).toBe(legacy.baseUrl);
      expect((await restarted.settingsStorage.get()).defaultModel).toEqual(selection);
    },
  );

  it.each(['opencode-v1', 'opencode-v2'] as const)(
    '%s keeps per-model provider labels when connections merge and preserves user overrides on reload',
    async kind => {
      state.v2Models = [
        { providerID: 'first', modelID: 'one', baseURL: 'https://fixture.invalid', apiKey: 'fixture-key' },
        {
          providerID: 'second',
          modelID: 'two',
          baseURL: 'https://fixture.invalid',
          apiKey: 'fixture-key',
          variants: ['high'],
        },
      ];
      const load = async () => {
        state.v1Providers = state.v2Models.map(m => ({
          id: m.providerID,
          baseURL: m.baseURL,
          apiKey: m.apiKey,
          models: [{ id: m.modelID }],
        }));
        return loadExternalProviders({ ...agent, kind });
      };
      await load();
      let [provider] = await providersStorage.get();
      expect(provider.models.map(m => modelProviderName(provider, m))).toEqual(['first', 'second']);
      provider = {
        ...provider,
        name: 'My provider',
        models: provider.models.map(m => ({ ...m, overrides: { contextWindow: 32768 } })),
      };
      await providersStorage.set([provider]);
      state.v2Models.push({
        providerID: 'third',
        modelID: 'three',
        baseURL: 'https://fixture.invalid',
        apiKey: 'fixture-key',
        variants: ['low'],
      });
      await load();
      const [merged] = await providersStorage.get();
      expect(merged.models.map(m => modelProviderName(merged, m))).toEqual([
        'My provider',
        'My provider',
        'My provider',
      ]);
      expect(merged.models[0]).toEqual(provider.models[0]);
      expect(merged.models[2].reasoningEfforts).toBeUndefined();
    },
  );

  it('allocates a separate ID when an existing synthetic ID has a different connection', async () => {
    state.v2Models = [
      { providerID: 'source', modelID: 'one', baseURL: 'https://fixture.invalid', apiKey: 'fixture-key' },
    ];
    await loadExternalProviders(agent);
    const [provider] = await providersStorage.get();
    const changed = { ...provider, baseUrl: 'https://other.invalid', name: 'Custom' };
    await providersStorage.set([changed]);
    state.v2Models.push({ ...state.v2Models[0], modelID: 'two' });
    expect((await loadExternalProviders(agent)).models).toBe(2);
    expect((await providersStorage.get())[0]).toEqual(changed);
    expect((await providersStorage.get())[1].id).not.toBe(changed.id);
    const otherKind = { ...provider, kind: 'ollama' as const };
    await providersStorage.set([otherKind]);
    expect((await loadExternalProviders(agent)).models).toBe(2);
    expect((await providersStorage.get())[0]).toEqual(otherKind);
    await providersStorage.set([provider]);
    await keysStorage.set({ [provider.id]: 'user-edited-fixture-key' });
    expect((await loadExternalProviders(agent)).models).toBe(2);
    expect((await providersStorage.get())[0]).toEqual(provider);
    expect((await keysStorage.get())[provider.id]).toBe('user-edited-fixture-key');
  });

  it.each([
    ['https://fixture-user:fixture-password@fixture.invalid:8443/v1?token=fixture-token', 'fixture.invalid:8443'],
    ['http://[::1]:8787/v1', '[::1]:8787'],
    ['invalid/fixture-private-path', 'invalid/fixture-private-path'],
  ])('strips only the exact generated connection suffix without changing user-created names', (baseUrl, suffix) => {
    const provider = {
      id: 'ext-1234abcd',
      kind: 'openai-compatible' as const,
      name: `source · region · ${suffix}`,
      baseUrl,
      models: [],
    };
    expect(modelProviderName(provider)).toBe('source · region');
    expect(modelProviderName({ ...provider, id: 'user-uuid' })).toBe(provider.name);
    expect(modelProviderName({ ...provider, kind: 'ollama' })).toBe(provider.name);
    expect(modelProviderName({ ...provider, name: 'My provider · custom' })).toBe('My provider · custom');
  });

  it('refuses malformed imported URLs without publishing credentials or reflecting their contents', async () => {
    state.v2Models = [
      { providerID: 'source', modelID: 'model', baseURL: 'not-a-url/fixture-secret', apiKey: 'fixture-key' },
    ];
    await expect(loadExternalProviders(agent)).rejects.toThrow(
      'Invalid imported provider endpoint. Use an HTTP(S) API address without userinfo, query or fragment.',
    );
    expect(await providersStorage.get()).toEqual([]);
    expect(await keysStorage.get()).toEqual({});
  });

  it('V2：同一 (baseURL, apiKey) 的多个模型归一个 provider，三元组去重', async () => {
    state.v2Models = [
      {
        providerID: 'volc',
        modelID: 'glm-5.3',
        name: 'glm-5.3',
        baseURL: 'https://ark/v3',
        apiKey: 'k1',
        variants: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'default' }],
      },
      { providerID: 'volc', modelID: 'glm-5.3', name: 'glm-5.3', baseURL: 'https://ark/v3', apiKey: 'k1' },
      { providerID: 'volc', modelID: 'glm-5.3-flash', name: 'flash', baseURL: 'https://ark/v3', apiKey: 'k1' },
    ];
    const r = await loadExternalProviders(agent);
    expect(r.providers).toBe(1);
    expect(r.models).toBe(2);
    const providers = await providersStorage.get();
    expect(providers).toHaveLength(1);
    expect(providers[0].kind).toBe('openai-compatible');
    expect(providers[0].name).toBe('volc');
    expect(providers[0].models.map(m => m.name).sort()).toEqual(['glm-5.3', 'glm-5.3-flash']);
    const glm = providers[0].models.find(m => m.name === 'glm-5.3');
    expect(glm?.reasoningEfforts).toEqual(['low', 'medium', 'high']);
    const flash = providers[0].models.find(m => m.name === 'glm-5.3-flash');
    expect(flash?.reasoningEfforts).toBeUndefined();
    expect(resolveProviderApiKey(await keysStorage.get(), providers[0])).toBe('k1');
  });

  it('不同 apiKey → 不同 provider；重复调用幂等', async () => {
    state.v2Models = [
      { providerID: 'a', modelID: 'm1', name: 'm1', baseURL: 'https://x', apiKey: 'k1' },
      { providerID: 'b', modelID: 'm2', name: 'm2', baseURL: 'https://x', apiKey: 'k2' },
    ];
    const first = await loadExternalProviders(agent);
    expect(first.providers).toBe(2);
    const second = await loadExternalProviders(agent);
    expect(second.providers).toBe(0);
    expect(second.models).toBe(0);
    expect(await providersStorage.get()).toHaveLength(2);
  });

  it('缺 baseURL/apiKey 的模型跳过（不可直连的不注册）', async () => {
    state.v2Models = [{ providerID: 'p', modelID: 'm', name: 'm' }];
    const r = await loadExternalProviders(agent);
    expect(r.models).toBe(0);
    expect(await providersStorage.get()).toHaveLength(0);
  });

  it('V1：provider 载荷带连接信息时可合成', async () => {
    state.v1Providers = [
      {
        id: 'zhipu',
        name: 'zhipuai',
        hasKey: true,
        apiKey: 'kv1',
        baseURL: 'https://open.bigmodel.cn/api/paas/v4',
        models: [{ id: 'glm-5.3', name: 'glm-5.3' }],
      },
    ];
    const r = await loadExternalProviders({ ...agent, kind: 'opencode-v1' });
    expect(r.providers).toBe(1);
    const providers = await providersStorage.get();
    expect(providers[0].baseUrl).toBe('https://open.bigmodel.cn/api/paas/v4');
    expect(providers[0].name).toBe('zhipu');
    expect(providers[0].models[0].name).toBe('glm-5.3');
  });

  it('DEFAULT_SETTINGS 不再含退役的内置开关字段', () => {
    expect('builtinAgent' in DEFAULT_SETTINGS).toBe(false);
  });
});
