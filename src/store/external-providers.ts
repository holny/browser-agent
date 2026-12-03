// 外置智能体的模型 → 内置 provider：从 V1/V2 的模型清单里提取上游连接信息
// （baseURL+apiKey+modelID），按三元组去重后注册为 openai-compatible provider，
// 内置智能体（BrowserAgent）据此获得外置订阅里的可用模型。幂等：重复调用只合并增量。
// 另含 BrowserAgent 子代理定义的部署与验证（写引擎配置目录 / PATCH config，清单轮询确认）。
import {
  agentsStorage,
  agentKeysStorage,
  bindProviderApiKey,
  effectiveAgentDirectory,
  resolveAgentPassword,
  keysStorage,
  modelProviderName,
  providersStorage,
  providerCredentialTarget,
  resolveProviderApiKey,
  settingsStorage,
  type AgentConfig,
  type ModelEntry,
} from './settings';
import { STORAGE_PREFIX } from './identifiers';
import type { ReasoningEffort } from '../llm/catalogue';
import { listModels } from '@src/opencode-v2';
import { listProviders } from '@src/opencode-v1';

/** 引擎 variants → 内置推理档位词表（字符串 id 或 {id} 对象两种形态；default 等非档位变体跳过）。 */
function toEfforts(variants: readonly (string | { id?: string })[] | undefined): ReasoningEffort[] | undefined {
  const valid = variants
    ?.map(v => (typeof v === 'string' ? v : (v?.id ?? '')))
    .filter((v): v is ReasoningEffort => v === 'low' || v === 'medium' || v === 'high' || v === 'none');
  return valid?.length ? valid : undefined;
}

/** 一个上游连接的稳定 id：ext- + (baseURL|apiKey) 的 FNV-1a 前 8 位十六进制。 */
function synthId(baseUrl: string, apiKey: string): string {
  let h = 0x811c9dc5;
  const s = `${baseUrl}|${apiKey}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `ext-${h.toString(16).padStart(8, '0')}`;
}

type EngineModels = Map<string, { providerName: string; efforts?: ReasoningEffort[] }>;
type ImportedConnection = {
  baseUrl: string;
  apiKey: string;
  name: string;
  models: EngineModels;
};

export interface LoadedExternal {
  providers: number;
  models: number;
  /** 本次解析到的模型名（跨 provider 组去重，保持引擎返回顺序）。 */
  modelNames: string[];
}

/** 从引擎模型清单提取上游连接信息（V2: /api/model 的 settings；V1: /provider 的 options）。 */
async function collectFromEngine(agent: AgentConfig): Promise<Map<string, ImportedConnection>> {
  const groups = new Map<string, ImportedConnection>();
  const password = resolveAgentPassword(await agentKeysStorage.get(), agent);
  const signal = AbortSignal.timeout(10_000);
  const add = (baseUrl: string, apiKey: string, providerName: string, modelId: string, efforts?: ReasoningEffort[]) => {
    if (!baseUrl || !apiKey || !modelId) return;
    if (!providerCredentialTarget({ kind: 'openai-compatible', baseUrl }))
      throw new Error(
        'Invalid imported provider endpoint. Use an HTTP(S) API address without userinfo, query or fragment.',
      );
    const key = JSON.stringify([baseUrl, apiKey]);
    const name = providerName || 'OpenAI-compatible';
    const group: ImportedConnection = groups.get(key) ?? { baseUrl, apiKey, name, models: new Map() };
    // 三元组去重：同 baseUrl+apiKey 下同名模型只留一份。
    if (!group.models.has(modelId)) group.models.set(modelId, { providerName: name, efforts });
    groups.set(key, group);
  };
  if (agent.kind === 'opencode-v2') {
    const models = await listModels({
      baseUrl: agent.url,
      directory: agent.directory,
      signal,
      ...(password ? { password } : {}),
    });
    for (const m of models) add(m.baseURL ?? '', m.apiKey ?? '', m.providerID, m.modelID, toEfforts(m.variants));
  } else {
    const providers = await listProviders({
      baseUrl: agent.url,
      directory: agent.directory ?? '',
      username: agent.username,
      password,
      signal,
    });
    for (const p of providers) {
      for (const m of p.models) add(m.baseURL ?? p.baseURL ?? '', p.apiKey ?? '', p.id, m.apiId ?? m.id);
    }
  }
  return groups;
}

/** 载入一个外置智能体的可用模型到内置 provider 列表。返回新增数与解析到的模型名。 */
async function importExternalProviders(agent: AgentConfig): Promise<LoadedExternal> {
  const groups = await collectFromEngine(agent);
  if (!groups.size) return { providers: 0, models: 0, modelNames: [] };
  // get() 无存储时返回模块级 fallback 数组本体——不能原地改写（会永久污染 fallback），必须拷贝。
  const providers = (await providersStorage.get()).map(p => ({ ...p, models: [...p.models] }));
  const keys = { ...(await keysStorage.get()) };
  let addedProviders = 0;
  let addedModels = 0;
  const parsedNames: string[] = [];
  const seenNames = new Set<string>();
  for (const group of groups.values()) {
    for (const modelId of group.models.keys()) {
      if (!seenNames.has(modelId)) {
        seenNames.add(modelId);
        parsedNames.push(modelId);
      }
    }
    let id = synthId(group.baseUrl, group.apiKey);
    const matching = providers.filter(p => {
      if (
        p.kind !== 'openai-compatible' ||
        providerCredentialTarget(p) !== providerCredentialTarget({ kind: 'openai-compatible', baseUrl: group.baseUrl })
      )
        return false;
      const stored = keys[p.id];
      if (
        /^ext-[0-9a-f]{8}$/.test(p.id) &&
        stored === group.apiKey &&
        !stored.startsWith('provider-key:') &&
        p.models.some(m => group.models.has(m.name))
      )
        keys[p.id] = bindProviderApiKey(p, group.apiKey);
      try {
        const matches = resolveProviderApiKey(keys, p) === group.apiKey;
        return matches;
      } catch {
        return false;
      }
    });
    const existing = matching[0];
    for (let suffix = 1; !existing && providers.some(p => p.id === id); suffix++)
      id = synthId(group.baseUrl, `${group.apiKey}\u0000${suffix}`);
    const entries = [...group.models.entries()].map(
      ([mid, metadata]) =>
        ({
          name: mid,
          externalProviderName: metadata.providerName,
          ...(metadata.efforts ? { reasoningEfforts: metadata.efforts } : {}),
        }) as ModelEntry,
    );
    if (existing) {
      if (
        existing.kind !== 'openai-compatible' ||
        providerCredentialTarget(existing) !==
          providerCredentialTarget({ kind: 'openai-compatible', baseUrl: group.baseUrl }) ||
        resolveProviderApiKey(keys, existing) !== group.apiKey
      )
        continue;
      const imported = /^ext-[0-9a-f]{8}$/.test(existing.id);
      if (imported && !existing.externalName && modelProviderName(existing) === group.name)
        existing.externalName = group.name;
      const names = new Set(matching.flatMap(p => p.models.map(m => m.name)));
      const fresh = entries
        .filter(m => !names.has(m.name))
        .map(({ name, externalProviderName }) => ({ name, externalProviderName }));
      existing.models = existing.models.map(m => {
        const metadata = group.models.get(m.name);
        return imported && metadata && !m.externalProviderName
          ? { ...m, externalProviderName: metadata.providerName }
          : m;
      });
      if (fresh.length) {
        existing.models = [...existing.models, ...fresh];
        addedModels += fresh.length;
      }
      continue;
    }
    providers.push({
      id,
      kind: 'openai-compatible',
      name: group.name,
      externalName: group.name,
      baseUrl: group.baseUrl,
      models: entries,
    });
    keys[id] = bindProviderApiKey({ kind: 'openai-compatible', baseUrl: group.baseUrl }, group.apiKey);
    addedProviders++;
    addedModels += group.models.size;
  }
  await keysStorage.set(keys);
  await providersStorage.set(providers);
  return { providers: addedProviders, models: addedModels, modelNames: parsedNames };
}

let importQueue: Promise<unknown> = Promise.resolve();

export function loadExternalProviders(agent: AgentConfig): Promise<LoadedExternal> {
  const run = async () => {
    const [settings, agents] = await Promise.all([settingsStorage.get(), agentsStorage.get()]);
    const directory = effectiveAgentDirectory(settings, agents.length ? agents : [agent]);
    return importExternalProviders({ ...agent, directory });
  };
  if (globalThis.navigator?.locks) return navigator.locks.request(`${STORAGE_PREFIX}.external-provider-import`, run);
  const result = importQueue.then(run, run);
  importQueue = result.catch(() => undefined);
  return result;
}

export async function refreshLegacyProviderCredential(providerId: string): Promise<void> {
  const stored = (await keysStorage.get())[providerId];
  if (!/^ext-[0-9a-f]{8}$/.test(providerId) || !stored || stored.startsWith('provider-key:')) return;
  const agents = await agentsStorage.get();
  for (const agent of agents.filter(a => a.kind === 'opencode-v2' || a.kind === 'opencode-v1')) {
    try {
      await loadExternalProviders(agent);
      const provider = (await providersStorage.get()).find(p => p.id === providerId);
      if (provider && resolveProviderApiKey(await keysStorage.get(), provider)) return;
    } catch {
      continue;
    }
  }
}

/** 载入全部已配置外置智能体的可用模型（worker 启动与配置变更后调用）。 */
export async function loadAllExternalProviders(): Promise<LoadedExternal> {
  const agents = await agentsStorage.get();
  const total: LoadedExternal = { providers: 0, models: 0, modelNames: [] };
  for (const agent of agents.filter(a => a.kind === 'opencode-v2' || a.kind === 'opencode-v1')) {
    const one = await loadExternalProviders(agent);
    total.providers += one.providers;
    total.models += one.models;
    total.modelNames.push(...one.modelNames);
  }
  return total;
}
