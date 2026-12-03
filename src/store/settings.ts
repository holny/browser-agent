// Settings, provider configurations and API keys in chrome.storage.local. Keys sit under a key of their own: they
// are never exported and never logged.
import type { ProviderKind } from '../llm/providers';
import { providerCredentialTarget } from '../llm/providers';
export { providerCredentialTarget } from '../llm/providers';
import { STORAGE_PREFIX } from './identifiers';
import { resolveProfile } from '../llm/profiles';
import type { LearntFacts } from '../llm/profiles';
import { MAX_CONTEXT_WINDOW, MIN_CONTEXT_WINDOW } from '../llm/catalogue';
import type { ReasoningEffort, ReasoningSupport } from '../llm/catalogue';
import { newId } from './conversations';
import { createStorage } from './storage';
import type { LivePair, ModelRef, PermissionMode } from './types';

export type UiLanguage = 'auto' | 'en' | 'zh_CN' | 'zh_TW';
export type Theme = 'system' | 'light' | 'dark';

export interface Settings {
  /** 兼容遗留存储的退役字段：内置智能体已恒开启，本字段不再被读取。 */
  builtinAgent?: boolean;
  /** 兼容遗留存储的退役字段：不再读取。 */
  builtinUnlockExpiresAt?: number;
  /** task 工具的委托链（按序 failover）：外置智能体 id 列表。 */
  subagentAgentIds?: string[];
  subagentModels?: Record<string, { providerID: string; modelID: string }>;
  /** task 工具的单次超时（秒）；默认 300。 */
  subagentTimeoutSec?: number;
  subagentAutoAllow?: boolean;
  defaultMode: PermissionMode;
  defaultModel: ModelRef | null;
  /** The effort for new conversations on a model that reasons; the latest choice in a picker. */
  reasoning: ReasoningEffort;
  turnCap: number;
  /** Custom instructions; at most CUSTOM_INSTRUCTIONS_MAX characters reach the prompt. */
  customInstructions: string;
  theme: Theme;
  uiLanguage: UiLanguage;
  /** 'auto': answer in the language of the user's message. */
  responseLanguage: string;
  /** The voice model for voice input, from an OpenAI or Gemini provider; null until one is chosen. */
  voiceModel: ModelRef | null;
  /** The language spoken for voice input, as a BCP 47 tag; 'auto' lets the voice model detect it. */
  dictationLanguage: string;
  /** The first-use notice for Auto mode was shown. */
  autoNoticeShown: boolean;
  /** What to do with the tabs the agent opened when a conversation ends. */
  agentTabsOnEnd: 'ask' | 'close' | 'keep';
  onboarded: boolean;
  /** The anonymous daily ping that counts active users. */
  analyticsPing: boolean;
  /** The daily usage counts. */
  analyticsStats: boolean;
  /** A glowing border on the pages a working run acts on. */
  pageBorder: boolean;
  /** The brain behind a run: which agent handles it. Null means the extension's built-in agent. */
  defaultAgentId: string | null;
  /** 全局项目目录（OpenCode 的 location）：所有智能体共用；会话与浏览器工具绑定在它上。 */
  agentDirectory: string;
  /** 遗留标记：废弃的 ACP 实验（acpMode）与旧引擎字段（agentEngine/v2Service*）的迁移在 Worker 首启完成。 */
  legacyAgentMigrated: boolean;
}

export type AgentEngine = 'builtin' | 'opencode-v2';

/** 一个外部智能体接入配置： kind 决定协议与连接字段。 */
export interface AgentConfig {
  id: string;
  kind: 'opencode-v2' | 'opencode-v1';
  name: string;
  /** OpenCode V2 服务地址，如 http://localhost:4096。 */
  url: string;
  /** 项目目录（OpenCode 的 location）：会话与浏览器工具绑定在它上。 */
  directory?: string;
  username?: string;
}

export function effectiveAgentDirectory(
  settings: Pick<Settings, 'agentDirectory'>,
  agents: readonly AgentConfig[],
): string {
  return settings.agentDirectory?.trim() || agents.find(agent => agent.directory?.trim())?.directory?.trim() || '';
}

// Built-in agent surface: always on (user decision 2026-11-30 — the password unlock was retired). The settings
// fields remain in stored data for compatibility but no longer gate anything.
export function builtinAgentEnabled(_s?: Pick<Settings, 'builtinAgent'>): boolean {
  return true;
}

export const BUILTIN_AGENT_ID = 'builtin';

export const DEFAULT_SETTINGS: Settings = {
  subagentTimeoutSec: 300,
  defaultMode: 'ask',
  defaultModel: null,
  reasoning: 'medium',
  turnCap: 100,
  customInstructions: '',
  theme: 'system',
  uiLanguage: 'auto',
  responseLanguage: 'auto',
  voiceModel: null,
  dictationLanguage: 'auto',
  autoNoticeShown: false,
  agentTabsOnEnd: 'ask',
  onboarded: false,
  analyticsPing: true,
  analyticsStats: true,
  pageBorder: true,
  defaultAgentId: BUILTIN_AGENT_ID,
  agentDirectory: '',
  legacyAgentMigrated: false,
};

/** Stored settings over the defaults, so a field added later has its default. */
export function mergeSettings(stored: unknown): Settings {
  const raw = stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  const merged = { ...DEFAULT_SETTINGS, ...raw } as Settings & Record<string, unknown>;
  if (!('subagentAgentIds' in raw) && Array.isArray(raw.taskAgentIds)) {
    merged.subagentAgentIds = raw.taskAgentIds.filter((id): id is string => typeof id === 'string');
  }
  if (!('subagentTimeoutSec' in raw) && typeof raw.taskTimeoutSec === 'number') {
    merged.subagentTimeoutSec = raw.taskTimeoutSec;
  }
  delete merged.taskAgentIds;
  delete merged.taskTimeoutSec;
  // `acpMode` was the abandoned ACP experiment; a user left in it moves to the V2 engine.
  if (!('defaultAgentId' in raw) && (raw.acpMode === true || raw.agentEngine === 'opencode-v2'))
    merged.defaultAgentId = 'opencode-v2';
  delete merged.acpMode;
  delete merged.agentEngine;
  return merged;
}

export const settingsStorage = createStorage<Settings>(`${STORAGE_PREFIX}.settings`, DEFAULT_SETTINGS, {
  liveUpdate: true,
  merge: mergeSettings,
});

/** 已添加的智能体接入配置（内置 Agent 不在此列，它是隐含选项）。同名条目不合并：名称重复由界面检测报错。 */
export const AGENTS_STORAGE_KEY = `${STORAGE_PREFIX}.agents`;
export const agentsStorage = createStorage<AgentConfig[]>(AGENTS_STORAGE_KEY, [], { liveUpdate: true });
/** 智能体的服务密码，按 agent id 存放：永不导出、永不日志。值是新式信封（目标绑定）或待迁移的旧明文。 */
export const AGENT_KEYS_STORAGE_KEY = `${STORAGE_PREFIX}.agent-keys`;
export const agentKeysStorage = createStorage<Record<string, string>>(AGENT_KEYS_STORAGE_KEY, {}, { liveUpdate: true });

export function findAgent(list: AgentConfig[], id: string): AgentConfig | null {
  return list.find(a => a.id === id) ?? null;
}

export function addAgent(list: AgentConfig[], config: Omit<AgentConfig, 'id'>): AgentConfig[] {
  return [...list, { ...config, id: newId() }];
}

/** 智能体的服务密码在 agent-keys 里，键为 `agent:<id>`。 */
export function agentKeyOf(id: string): string {
  return `agent:${id}`;
}

type CredentialTarget = { id: string; kind?: AgentConfig['kind']; url?: string; username?: string };

function credentialTarget(agent: CredentialTarget): string | undefined {
  try {
    if (!agent.kind || !agent.url) return undefined;
    const url = new URL(agent.url.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      return undefined;
    return JSON.stringify([
      agent.kind,
      url.href.replace(/\/+$/, ''),
      agent.kind === 'opencode-v1' ? agent.username || 'opencode' : 'opencode',
    ]);
  } catch {
    return undefined;
  }
}

export function bindAgentPassword(agent: AgentConfig, password: string): string {
  const target = credentialTarget(agent);
  if (!target) throw new Error('Invalid agent service address');
  return JSON.stringify({ version: 1, target, password });
}

export function resolveAgentPassword(keys: Record<string, string>, agent: CredentialTarget): string | undefined {
  const target = credentialTarget(agent);
  if (!target) return undefined;
  try {
    const entry: unknown = JSON.parse(keys[agentKeyOf(agent.id)] ?? '');
    if (typeof entry !== 'object' || entry === null) return undefined;
    const envelope = entry as Record<string, unknown>;
    return envelope.version === 1 && envelope.target === target && typeof envelope.password === 'string'
      ? envelope.password
      : undefined;
  } catch {
    return undefined;
  }
}

export async function saveAgent(config: AgentConfig, password: string | undefined): Promise<void> {
  if (password !== undefined)
    await agentKeysStorage.set(keys => ({ ...keys, [agentKeyOf(config.id)]: bindAgentPassword(config, password) }));
  await agentsStorage.set(list =>
    list.some(agent => agent.id === config.id)
      ? list.map(agent => (agent.id === config.id ? config : agent))
      : [...list, config],
  );
}

function isBoundEnvelope(value: string): boolean {
  try {
    const entry: unknown = JSON.parse(value);
    if (typeof entry !== 'object' || entry === null) return false;
    const envelope = entry as Record<string, unknown>;
    return envelope.version === 1 && typeof envelope.target === 'string' && typeof envelope.password === 'string';
  } catch {
    return false;
  }
}

/**
 * 旧版明文密码迁移计划：按 id 把明文绑定到该智能体当前的（kind、url、用户名）目标上；智能体已删除或目标不可绑定的
 * 明文直接丢弃（宁可不发也不能发往未知地址）；已绑定信封与他键原样保留。无可变更时返回 null。
 */
export function planLegacyAgentPasswords(
  agents: AgentConfig[],
  keys: Record<string, string>,
): Record<string, string> | null {
  let changed = false;
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(keys)) {
    if (!key.startsWith('agent:') || typeof value !== 'string' || isBoundEnvelope(value)) {
      next[key] = value;
      continue;
    }
    const agent = agents.find(a => a.id === key.slice('agent:'.length));
    if (agent && value !== '' && credentialTarget(agent) !== undefined) {
      next[key] = bindAgentPassword(agent, value);
    }
    changed = true;
  }
  return changed ? next : null;
}

function agentsSignature(agents: AgentConfig[]): string {
  return JSON.stringify(agents.map(a => [a.id, a.kind, a.url, a.kind === 'opencode-v1' ? a.username : undefined]));
}

/**
 * 一次性迁移 worker 启动时调用：对 agents 与 agent-keys 做同一次原子快照读取，把旧明文密码绑定到智能体当前
 * 目标；写入前重读确认期间无并发变更（有则换新状态重试，三次后放弃——放弃只是维持“解析失败需重输”，不会错发）。
 * 返回迁移（含丢弃）的条数。
 */
export async function migrateLegacyAgentPasswords(): Promise<number> {
  const local = globalThis.chrome?.storage?.local;
  if (!local?.get || !local?.set) return 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const snap = (await local.get([AGENTS_STORAGE_KEY, AGENT_KEYS_STORAGE_KEY])) as Record<string, unknown>;
    const agents = Array.isArray(snap[AGENTS_STORAGE_KEY]) ? (snap[AGENTS_STORAGE_KEY] as AgentConfig[]) : [];
    const keys = (snap[AGENT_KEYS_STORAGE_KEY] ?? {}) as Record<string, string>;
    const next = planLegacyAgentPasswords(agents, keys);
    if (!next) return 0;
    const verify = (await local.get([AGENTS_STORAGE_KEY, AGENT_KEYS_STORAGE_KEY])) as Record<string, unknown>;
    const verifyAgents = Array.isArray(verify[AGENTS_STORAGE_KEY]) ? (verify[AGENTS_STORAGE_KEY] as AgentConfig[]) : [];
    if (agentsSignature(verifyAgents) !== agentsSignature(agents)) continue;
    if (JSON.stringify(verify[AGENT_KEYS_STORAGE_KEY] ?? {}) !== JSON.stringify(keys)) continue;
    await local.set({ [AGENT_KEYS_STORAGE_KEY]: next });
    let migrated = 0;
    for (const key of Object.keys(next)) if (next[key] !== keys[key]) migrated += 1;
    return migrated;
  }
  return 0;
}

export type { ProviderKind };

/** Overrides of a model's profile; Settings sets the window of the default model, and the checks set the others. */
export interface ProfileOverrides {
  contextWindow?: number;
  maxOutput?: number;
  vision?: boolean;
}

export interface ModelEntry {
  name: string;
  externalProviderName?: string;
  /** 模型声明的推理档位（外置引擎 variants 合成）；档位选择器与 wire 直发据此生效。 */
  reasoningEfforts?: ReasoningEffort[];
  overrides?: ProfileOverrides;
  /** Detected from a local server: the window when it is the one the server loaded, else only a lower bound. */
  detectedContext?: number;
  /** Whether `detectedContext` is the window the server has loaded. */
  detectedLoaded?: boolean;
  /** Test models found no tool calling; the model cannot be chosen for the agent. */
  noToolCalling?: boolean;
  /** What the model's API said at the last test; replaced whole at each test. */
  fromApi?: LearntFacts;
  /** What a probe or a run's fallback found; a field changes only with a new answer. */
  tested?: LearntFacts;
  /** An older version's probe value, read once as `tested` and not written again. */
  reasoningSupport?: ReasoningSupport;
}

/**
 * The two records of what was learnt about a model, with an older version's `reasoningSupport` read as `tested`:
 * `none` as "reasons: no", `optional` as "reasons", since that probe never proved None.
 */
export function learnt(model: ModelEntry): { fromApi?: LearntFacts; tested?: LearntFacts } {
  const legacy =
    model.reasoningSupport && model.tested?.reasons === undefined
      ? { reasons: model.reasoningSupport !== 'none', at: '' }
      : undefined;
  const tested = legacy ? { ...legacy, ...model.tested } : model.tested;
  return { ...(model.fromApi ? { fromApi: model.fromApi } : {}), ...(tested ? { tested } : {}) };
}

export interface ProviderConfig {
  id: string;
  kind: ProviderKind;
  name: string;
  externalName?: string;
  baseUrl?: string;
  models: ModelEntry[];
}

export function selectableModels(
  providers: ProviderConfig[],
  keys: Record<string, string>,
  preferred?: ModelRef | null,
): Array<{ provider: ProviderConfig; model: ModelEntry }> {
  const choices = new Map<string, { provider: ProviderConfig; model: ModelEntry }>();
  for (const provider of providers) {
    let apiKey: string | undefined;
    try {
      apiKey = resolveProviderApiKey(keys, provider);
    } catch {
      apiKey = undefined;
    }
    for (const model of provider.models) {
      if (model.noToolCalling) continue;
      const key =
        provider.baseUrl && apiKey
          ? JSON.stringify([provider.kind, provider.baseUrl, apiKey, model.name])
          : JSON.stringify([provider.id, model.name]);
      const previous = choices.get(key);
      if (
        !previous ||
        (preferred?.providerId === provider.id &&
          preferred.model === model.name &&
          previous.provider.id !== provider.id)
      )
        choices.set(key, { provider, model });
    }
  }
  return [...choices.values()];
}

export function modelProviderName(provider: ProviderConfig, model?: ModelEntry): string {
  if (provider.kind !== 'openai-compatible' || !/^ext-[0-9a-f]{8}$/.test(provider.id)) return provider.name;
  let name = provider.name;
  if (provider.baseUrl) {
    let suffix = provider.baseUrl;
    try {
      suffix = new URL(provider.baseUrl).host;
    } catch {
      suffix = provider.baseUrl;
    }
    const ending = ` · ${suffix}`;
    if (suffix && name.endsWith(ending) && (!provider.externalName || name === `${provider.externalName}${ending}`))
      name = name.slice(0, -ending.length);
  }
  return provider.externalName === name ? (model?.externalProviderName ?? name) : name;
}

export const providersStorage = createStorage<ProviderConfig[]>(`${STORAGE_PREFIX}.providers`, [], {
  liveUpdate: true,
});

/** API keys by provider id. Never exported, never logged, never sent anywhere but to their provider. */
export const keysStorage = createStorage<Record<string, string>>(`${STORAGE_PREFIX}.keys`, {}, { liveUpdate: true });

const PROVIDER_KEY_PREFIX = 'provider-key:';
export const IMPORTED_PROVIDER_CREDENTIAL_WARNING =
  'Imported provider credential is not trusted for this endpoint. In Settings → Agents, reconnect the original V1/V2 service and refresh its models. Keep the original provider address; imported keys are restored automatically only when the service confirms the same endpoint and key.';

export function bindProviderApiKey(
  provider: Pick<ProviderConfig, 'kind' | 'baseUrl'>,
  apiKey: string,
): string {
  const target = providerCredentialTarget(provider);
  if (!target)
    throw new Error(
      'Invalid imported provider endpoint. Use an HTTP(S) API address without userinfo, query or fragment.',
    );
  return `${PROVIDER_KEY_PREFIX}${JSON.stringify({ version: 1, target, apiKey })}`;
}

export function resolveProviderApiKey(keys: Record<string, string>, provider: ProviderConfig): string | undefined {
  const stored = keys[provider.id];
  if (!stored) return undefined;
  if (!stored.startsWith(PROVIDER_KEY_PREFIX)) {
    if (/^ext-[0-9a-f]{8}$/.test(provider.id)) throw new Error(IMPORTED_PROVIDER_CREDENTIAL_WARNING);
    return stored;
  }
  try {
    const entry: unknown = JSON.parse(stored.slice(PROVIDER_KEY_PREFIX.length));
    if (entry && typeof entry === 'object') {
      const envelope = entry as Record<string, unknown>;
      const target = providerCredentialTarget(provider);
      if (target && envelope.version === 1 && envelope.target === target && typeof envelope.apiKey === 'string')
        return envelope.apiKey;
    }
  } catch {
    throw new Error(IMPORTED_PROVIDER_CREDENTIAL_WARNING);
  }
  throw new Error(IMPORTED_PROVIDER_CREDENTIAL_WARNING);
}

export const LOCAL_KINDS: ReadonlySet<ProviderKind> = new Set(['ollama', 'lmstudio']);

/**
 * A provider with a new base URL. What was learnt about its models describes the old server, so the detected window,
 * the tool-calling mark and the reasoning probe's value are cleared.
 */
export function withBaseUrl(provider: ProviderConfig, baseUrl: string): ProviderConfig {
  if ((provider.baseUrl ?? '') === baseUrl) return provider;
  return {
    ...provider,
    baseUrl,
    models: provider.models.map(({ name, overrides }) => ({ name, ...(overrides ? { overrides } : {}) })),
  };
}

/**
 * Keeps facts a run learnt about a model in its `tested` record, unless the provider's base URL changed since, since
 * they describe the server the run talked to. A window the provider stated below the number the user set replaces that
 * number, in the same write: the provider's own word wins.
 */
export async function learnFacts(
  providerId: string,
  baseUrl: string | undefined,
  modelName: string,
  facts: Omit<LearntFacts, 'at'>,
): Promise<void> {
  await providersStorage.set(list =>
    list.map(p =>
      p.id !== providerId || (p.baseUrl ?? '') !== (baseUrl ?? '')
        ? p
        : {
            ...p,
            models: p.models.map(m => {
              if (m.name !== modelName) return m;
              const learnt = { ...m, tested: { ...m.tested, ...facts, at: new Date().toISOString() } };
              const set = m.overrides?.contextWindow;
              if (!facts.contextWindow || !set || facts.contextWindow >= set) return learnt;
              const overrides: ProfileOverrides = { ...m.overrides };
              delete overrides.contextWindow;
              if (Object.keys(overrides).length) return { ...learnt, overrides };
              delete (learnt as ModelEntry).overrides;
              return learnt;
            }),
          },
    ),
  );
}

/** A live conversation's pair in `chrome.storage.session`; only the worker writes it. */
export const liveKey = (conversationId: string) => `${STORAGE_PREFIX}.live.${conversationId}`;

export async function getLive(conversationId: string): Promise<LivePair | undefined> {
  const key = liveKey(conversationId);
  return (await chrome.storage.session.get(key))[key] as LivePair | undefined;
}

export async function setLive(conversationId: string, pair: LivePair): Promise<void> {
  await chrome.storage.session.set({ [liveKey(conversationId)]: pair });
}

export async function removeLive(conversationId: string): Promise<void> {
  await chrome.storage.session.remove(liveKey(conversationId));
}

export function findProvider(providers: ProviderConfig[], id: string): ProviderConfig | null {
  return providers.find(p => p.id === id) ?? null;
}

export function findModel(
  providers: ProviderConfig[],
  ref: ModelRef | null | undefined,
): { provider: ProviderConfig; model: ModelEntry } | null {
  if (!ref) return null;
  const provider = providers.find(p => p.id === ref.providerId);
  const model = provider?.models.find(m => m.name === ref.model);
  return provider && model ? { provider, model } : null;
}

/**
 * The model a conversation uses: the first of `wanted` that is configured and passed the tool test, else the first
 * such model. Null only when there is none. The panel's picker follows the same rule.
 */
export function usableModel(
  providers: ProviderConfig[],
  ...wanted: Array<ModelRef | null | undefined>
): ModelRef | null {
  for (const ref of wanted) {
    const found = findModel(providers, ref);
    if (found && !found.model.noToolCalling) return { providerId: found.provider.id, model: found.model.name };
  }
  for (const p of providers) {
    const m = p.models.find(x => !x.noToolCalling);
    if (m) return { providerId: p.id, model: m.name };
  }
  return null;
}

/** Whether a configured model reasons: what Test models learnt, else the catalogue. */
export function capabilityOf(
  providers: ProviderConfig[],
  ref: ModelRef | null | undefined,
): ReasoningSupport | undefined {
  const found = findModel(providers, ref);
  if (!found) return undefined;
  return resolveProfile({
    kind: found.provider.kind,
    modelName: found.model.name,
    baseUrl: found.provider.baseUrl,
    efforts: found.model.reasoningEfforts,
    ...learnt(found.model),
  }).reasoning;
}

/**
 * The window a configured model runs at when the user sets none, which Settings shows as "Auto (N)": the profile
 * resolved without the user's window, from what was learnt, the model's API, the catalogue and the local server.
 */
export function autoWindow(providers: ProviderConfig[], ref: ModelRef | null | undefined): number | undefined {
  const found = findModel(providers, ref);
  if (!found) return undefined;
  const overrides: ProfileOverrides = { ...found.model.overrides };
  delete overrides.contextWindow;
  return resolveProfile({
    kind: found.provider.kind,
    modelName: found.model.name,
    baseUrl: found.provider.baseUrl,
    overrides,
    detectedContext: found.model.detectedContext,
    detectedLoaded: found.model.detectedLoaded,
    ...learnt(found.model),
  }).contextWindow;
}

/**
 * A window typed in Settings: null for an empty field (Auto), the number for a whole number of tokens in range, plain
 * or with a separator between groups of three digits (`200,000`, `200.000`, `200 000`), undefined for anything else,
 * which is not stored: a decimal such as `128000.5` is not read as digits.
 */
export function windowFromText(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!/^(\d+|\d{1,3}([,.\s'_\u00a0\u202f]\d{3})+)$/.test(trimmed)) return undefined;
  const n = Number(trimmed.replace(/\D/g, ''));
  return n >= MIN_CONTEXT_WINDOW && n <= MAX_CONTEXT_WINDOW ? n : undefined;
}

/** Stores the user's window on a model's entry, or removes it (null) so the model runs at Auto. */
export async function setContextWindow(ref: ModelRef, contextWindow: number | null): Promise<void> {
  await providersStorage.set(list =>
    list.map(p =>
      p.id !== ref.providerId
        ? p
        : {
            ...p,
            models: p.models.map(m => {
              if (m.name !== ref.model) return m;
              const overrides: ProfileOverrides = { ...m.overrides };
              if (contextWindow === null) delete overrides.contextWindow;
              else overrides.contextWindow = contextWindow;
              const next: ModelEntry = { ...m, overrides };
              if (!Object.keys(overrides).length) delete next.overrides;
              return next;
            }),
          },
    ),
  );
}

/** A site's rule: one map, keyed with `siteOf`, one rule per site. */
export type SiteRule = 'allow' | 'ask' | 'block';

export interface SiteRuleEntry {
  rule: SiteRule;
  setAt: string;
}

export const siteRulesStorage = createStorage<Record<string, SiteRuleEntry>>(
  `${STORAGE_PREFIX}.siteRules`,
  {},
  { liveUpdate: true },
);

/**
 * The policy for a classified write: a site's rule decides, otherwise the mode. A pure function of two values.
 */
export function decideWrite(mode: PermissionMode, rule: 'allow' | 'ask' | undefined): 'run' | 'ask' {
  if (rule) return rule === 'allow' ? 'run' : 'ask';
  return mode === 'auto' ? 'run' : 'ask';
}
