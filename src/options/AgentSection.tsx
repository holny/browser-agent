// Settings → Agent: 智能体接入管理。
// 布局：上方「运行设置」卡（默认智能体 + 全局项目目录），下方「智能体」卡（智能体卡片列表 + 添加行）。
// 每张智能体卡是草稿 + 保存：类型即时生效，名称/地址/密码在草稿里改，点「保存」统一校验落盘；
// 项目目录是全局设置（Settings.agentDirectory），所有智能体共用，不随单个智能体走。
import { useState } from 'react';
import type { ReactNode } from 'react';
import {
  saveAgent,
  agentKeyOf,
  resolveAgentPassword,
  agentKeysStorage,
  agentsStorage,
  BUILTIN_AGENT_ID,
  builtinAgentEnabled,
  effectiveAgentDirectory,
  DEFAULT_SETTINGS,
  settingsStorage,
  type AgentConfig,
} from '@src/store/settings';
import { loadExternalProviders } from '@src/store/external-providers';
import { newId } from '@src/store/conversations';
import { listProviders, probeV1Service } from '@src/opencode-v1';
import { DirectoryProbeError, isDirectoryMissing, probeService, TransportError } from '@src/opencode-v2';
import { useStorage } from '@src/ui/hooks';
import { t, type MessageKey } from '@src/ui/i18n';
import { useAgentHealth, type AgentHealth } from '@src/ui/agent-health';
import { StatusDot } from '@src/ui/status-dot';
import { Button, Input, Select, Switch } from '@src/ui/components';
import { TrashIcon, RestartIcon, PlusIcon } from '@src/ui/icons';
import { defaultServiceUrl, suggestedDirectory } from '@src/ui/platform';
import { ChoiceMenu, KeyInput } from './ProvidersSection';
import { SettingsCard, SettingsRow } from './SettingsCard';
import { SubagentModelSelect } from './SubagentModelSelect';

type AgentKind = AgentConfig['kind'];

const KIND_LABELS: Record<AgentKind, MessageKey> = { 'opencode-v2': 'agent.kindV2', 'opencode-v1': 'agent.kindV1' };
/** 每种类型的默认服务地址：V2 分平台端口，V1 用 opencode serve 的默认端口。 */
const kindDefaultUrl = (k: AgentKind): string => (k === 'opencode-v1' ? 'http://127.0.0.1:14096' : defaultServiceUrl());
const KINDS = Object.keys(KIND_LABELS) as AgentKind[];
const ICON_BUTTON =
  'rounded-md p-1.5 text-nb-muted hover:bg-nb-surface hover:text-nb-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent';

/** 与提供商卡片相同的两列行：左侧 9rem 标签，右侧控件。 */
function Line({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <>
      <span className="text-nb-muted sm:pt-1.5">{label}</span>
      <div className="flex min-w-0 flex-col gap-2">{children}</div>
    </>
  );
}

/** 服务端目录错误的本地化：目录缺失→提醒创建；非绝对路径→格式提醒；其余原样展示（多为服务端英文消息）。 */
/** 服务端校验错误的分类提示：目录缺失/初始化失败、密码不对、服务不可达，其余原样展示。 */
function serviceErrorText(error: unknown, dir: string): string {
  if (isDirectoryMissing(error)) return t('agent.v2DirMissing', { dir });
  if (error instanceof DirectoryProbeError) return t('agent.v2DirInitFailed', { reason: error.reason });
  if (error instanceof TransportError) {
    if (error.status === 401 || error.status === 403) return t('agent.v2BadPassword');
    return t('agent.v2Unreachable');
  }
  const raw = error instanceof Error ? error.message : '';
  if (/absolute directory/i.test(raw)) return t('agent.v2DirRequired');
  return raw || t('agent.v2Fail');
}

function ConnectionTest({
  url,
  password,
  username,
  directory,
  kind,
}: {
  url: string;
  password: string;
  username?: string;
  directory: string;
  kind: AgentKind;
}) {
  const [state, setState] = useState<'idle' | 'testing' | { ok: string } | { error: string }>('idle');
  const test = async () => {
    setState('testing');
    try {
      const options = {
        baseUrl: url,
        username,
        ...(password ? { password } : {}),
        timeoutMs: 8000,
        signal: AbortSignal.timeout(8000),
      };
      if (kind === 'opencode-v1') {
        // 目录级校验：/global/health 探活 + /path 触发目录实例初始化并回显解析结果。
        const info = await probeV1Service({ ...options, directory: directory.trim() });
        const noGit = info.worktree === '/' ? ` ${t('agent.v1NoGit')}` : '';
        return setState({ ok: `${t('agent.v2Ok', { version: info.version ?? 'V1' })}${noGit}` });
      }
      // 目录级探活：/api/info 带 x-opencode-directory（unknown 先经 /api/location 初始化再重查，loading 轮询）。
      const info = await probeService({ ...options, directory: directory.trim() });
      setState({ ok: t('agent.v2Ok', { version: info.version }) });
    } catch (error) {
      setState({ error: serviceErrorText(error, directory.trim()) });
    }
  };
  return (
    // items-start keeps the button at its own width: a long result line must not stretch it.
    <div className="flex min-w-0 flex-col items-start gap-1.5">
      <Button className="shrink-0" onClick={() => void test()} disabled={!url.trim() || state === 'testing'}>
        {state === 'testing' ? t('agent.v2Testing') : t('agent.v2Test')}
      </Button>
      {typeof state === 'object' && 'ok' in state ? (
        <p className="max-w-sm text-sm text-emerald-700 dark:text-emerald-400">{state.ok}</p>
      ) : null}
      {typeof state === 'object' && 'error' in state ? (
        <p className="max-w-sm text-sm text-red-600">{state.error}</p>
      ) : null}
    </div>
  );
}

function AgentCard({
  agent,
  health,
  refreshHealth,
  directory,
  isNameTaken,
  findSameAddress,
  draft = false,
  onRemove,
  onCreate,
}: {
  agent: AgentConfig;
  health?: AgentHealth;
  refreshHealth: () => void;
  /** 全局项目目录（连接测试用它）；旧数据回退到智能体自带的值，由父组件算好传入。 */
  directory: string;
  /** 检测名字是否已被其他智能体占用（保存时校验用）。 */
  isNameTaken: (name: string) => boolean;
  /** 检测同类型+同地址的智能体是否已存在（添加与修改都拦；excludeId 排除正在编辑的卡片自身）。 */
  findSameAddress?: (kind: AgentConfig['kind'], url: string, excludeId?: string) => AgentConfig | undefined;
  /** 草稿卡：服务校验通过后经 onCreate 落库；移除即放弃草稿。 */
  draft?: boolean;
  onRemove: () => void;
  onCreate?: (config: AgentConfig) => void;
}) {
  const storedKeys = useStorage(agentKeysStorage, {});
  const v2 = agent.kind === 'opencode-v2';
  const v1 = agent.kind === 'opencode-v1';
  // 草稿：改了先不落盘，「保存」统一校验写入；类型除外（它决定表单结构，即时生效）。
  const [name, setName] = useState(agent.name);
  const [url, setUrl] = useState(agent.url);
  const [password, setPassword] = useState<string | null>(null);
  const [username, setUsername] = useState(agent.username ?? 'opencode');
  const [feedback, setFeedback] = useState<{ ok?: string; warn?: string; error?: string } | null>(null);
  const targetPassword = password ?? resolveAgentPassword(storedKeys, { ...agent, url, username }) ?? '';
  const servicePassword = v1 ? targetPassword : targetPassword.trim();

  const [saving, setSaving] = useState(false);
  // 只有服务校验通过（连接可达 + 目录就绪，服务端顺便初始化）才保存；校验是异步的，按钮在期间显示连接中。
  const save = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setFeedback({ error: t('agent.nameEmpty') });
      return;
    }
    if (isNameTaken(trimmedName)) {
      setFeedback({ error: t('agent.nameDuplicate') });
      return;
    }
    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setFeedback({ error: t('agent.v2UrlEmpty') });
      return;
    }
    // 防呆（添加与修改都拦）：同类型+同地址（忽略结尾斜杠）的智能体已存在时不落库，提示去改那张卡。
    const dup = findSameAddress?.(agent.kind, trimmedUrl, draft ? undefined : agent.id);
    if (dup) {
      setFeedback({ error: t('agent.addressDuplicate', { name: dup.name }) });
      return;
    }
    let noModels = false;
    if (v2 || v1) {
      setSaving(true);
      setFeedback(null);
      try {
        const options = {
          baseUrl: trimmedUrl,
          username,
          ...(servicePassword ? { password: servicePassword } : {}),
          signal: AbortSignal.timeout(8000),
          timeoutMs: 8000,
        };
        if (v1) {
          await probeV1Service({ ...options, directory: directory.trim() });
          const providers = await listProviders({ ...options, directory: directory.trim() });
          // 凭据可能存在服务端的 auth.json（配置字段为空不代表无凭据）；暂无模型也不拦保存，仅琥珀色预警。
          if (!providers.some(p => p.models.length > 0)) noModels = true;
        } else {
          await probeService({ ...options, directory: directory.trim() });
        }
      } catch (e: unknown) {
        setSaving(false);
        setFeedback({ error: serviceErrorText(e, directory.trim()) });
        return;
      }
      setSaving(false);
    }
    const saved = { ...agent, name: trimmedName, url: trimmedUrl, ...(v1 ? { username: username || 'opencode' } : {}) };
    try {
      setSaving(true);
      await saveAgent(saved, password === null ? undefined : servicePassword);
      await loadExternalProviders({ ...saved, directory: directory.trim() });
      setFeedback({ ok: t('agent.instructionsSaved'), ...(noModels ? { warn: t('agent.v1NoModel') } : {}) });
      if (draft) onCreate?.(saved);
    } catch (error) {
      setFeedback({ error: serviceErrorText(error, directory.trim()) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <li className="flex flex-col gap-3 py-6">
      {/* 头部行：已保存的名称 + 健康刷新 + 移除 */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1.5 font-medium">
          {v2 || v1 ? <StatusDot health={health} /> : null}
          {agent.name || t(KIND_LABELS[agent.kind])}
        </span>
        <span className="flex-1" />
        {v2 || v1 ? (
          <button
            type="button"
            aria-label={t('agent.v2Test')}
            title={t('agent.v2Test')}
            className={ICON_BUTTON}
            onClick={() => refreshHealth()}>
            <RestartIcon size={16} />
          </button>
        ) : null}
        <button
          type="button"
          aria-label={t('agent.remove')}
          title={t('agent.remove')}
          className={ICON_BUTTON}
          onClick={onRemove}>
          <TrashIcon size={16} />
        </button>
      </div>
      <div className="grid grid-cols-1 gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-y-2">
        <Line label={t('agent.kind')}>
          <Select
            aria-label={t('agent.kind')}
            className="w-72 max-w-full"
            value={agent.kind}
            onChange={e =>
              void agentsStorage.set(list =>
                list.map(a => (a.id === agent.id ? { ...a, kind: e.target.value as AgentKind } : a)),
              )
            }>
            {KINDS.map(kind => (
              <option key={kind} value={kind}>
                {t(KIND_LABELS[kind])}
              </option>
            ))}
          </Select>
        </Line>
        <Line label={t('agent.name')}>
          <Input
            aria-label={t('agent.name')}
            className="w-72 max-w-full"
            value={name}
            onChange={e => {
              setName(e.target.value);
              setFeedback(null);
            }}
          />
        </Line>
        <Line label={t('agent.v2Url')}>
          <Input
            aria-label={t('agent.v2Url')}
            className="w-72 max-w-full"
            placeholder={kindDefaultUrl(agent.kind)}
            value={url}
            onChange={e => {
              setUrl(e.target.value);
              setPassword(null);
              setFeedback(null);
            }}
          />
        </Line>
        {v1 ? (
          <Line label={t('agent.serviceUsername')}>
            <Input
              aria-label={t('agent.serviceUsername')}
              className="w-72 max-w-full"
              value={username}
              onChange={e => {
                setUsername(e.target.value);
                setPassword(null);
              }}
            />
          </Line>
        ) : null}
        {(v2 || v1) ? (
          <Line label={t('agent.v2Password')}>
            <KeyInput
              label={t('agent.v2Password')}
              className="w-72 max-w-full"
              value={targetPassword}
              onChange={value => {
                setPassword(value);
                setFeedback(null);
              }}
            />
          </Line>
        ) : null}
      </div>
      {/* 服务接入提示：常驻显示，添加和修改时都需要 */}
      {v2 ? (
        <ul className="list-disc space-y-1 pl-4 text-xs text-nb-muted">
          <li>{t('agent.hintRunning')}</li>
          <li>{t('agent.hintServiceList')}</li>
        </ul>
      ) : null}
      {v1 ? (
        <ul className="list-disc space-y-1 pl-4 text-xs text-nb-muted">
          <li>{t('agent.hintV1Running')}</li>
        </ul>
      ) : null}
      {/* 操作行：测试连接 + 保存 + 反馈，并排；反馈只在点按后出现 */}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 pt-1 sm:pl-36">
        <ConnectionTest
          url={url}
          username={username}
          password={targetPassword}
          directory={directory}
          kind={agent.kind}
        />
        <Button variant="primary" className="border border-nb-accent" disabled={saving} onClick={() => void save()}>
          {saving ? t('agent.v2Testing') : t('agent.save')}
        </Button>
        {feedback?.ok ? (
          <p className="text-sm text-emerald-700 dark:text-emerald-400" role="status">
            {feedback.ok}
          </p>
        ) : null}
        {feedback?.warn ? (
          <p className="text-sm text-amber-600 dark:text-amber-400" role="status">
            {feedback.warn}
          </p>
        ) : null}
        {feedback?.error ? (
          <p className="text-sm text-red-600" role="alert">
            {feedback.error}
          </p>
        ) : null}
      </div>
    </li>
  );
}

/** 添加智能体：版式与「添加服务商」一致（类型菜单 + 主按钮，居中）；点击打开草稿卡，服务校验通过才落库。 */
function AddAgent({ hasDraft, onAdd }: { hasDraft: boolean; onAdd: (kind: AgentKind) => void }) {
  const [kind, setKind] = useState<AgentKind>('opencode-v2');
  return (
    <div className="mt-4 flex items-center gap-8 self-center">
      <ChoiceMenu
        label={t('agent.kind')}
        choices={KINDS.map(k => ({ value: k, label: t(KIND_LABELS[k]) }))}
        value={kind}
        onChoose={value => setKind(value as AgentKind)}
      />
      <Button
        variant="primary"
        className="inline-flex items-center gap-1.5 border border-nb-accent"
        disabled={hasDraft}
        onClick={() => onAdd(kind)}>
        <PlusIcon size={16} />
        {t('agent.add')}
      </Button>
    </div>
  );
}

export function AgentSection() {
  const agents = useStorage(agentsStorage, []);
  const settings = useStorage(settingsStorage, DEFAULT_SETTINGS);
  const builtin = builtinAgentEnabled(settings);
  const externalAgents = agents.filter(a => a.kind === 'opencode-v2' || a.kind === 'opencode-v1');
  const subagent =
    externalAgents.find(
      agent => agent.id === settings.subagentAgentIds?.find(id => externalAgents.some(item => item.id === id)),
    ) ?? externalAgents[0];
  // 全局目录：设置里的为准，存量智能体的 directory 作回退；健康探测与卡片都要用，先于探测声明。
  const storedDirectory = effectiveAgentDirectory(settings, agents);
  const { health: agentHealth, refresh: refreshAgentHealth } = useAgentHealth(
    externalAgents.map(a => ({
      id: a.id,
      url: a.url,
      kind: a.kind,
      username: a.username,
      directory: storedDirectory,
    })),
  );
  // 非内置构建没有内置引擎可选：默认值落到第一个智能体（存储里残留的 builtin 也这样处理）。
  const defaultId =
    !builtin && (settings.defaultAgentId ?? BUILTIN_AGENT_ID) === BUILTIN_AGENT_ID
      ? (agents[0]?.id ?? '')
      : (settings.defaultAgentId ?? (builtin ? BUILTIN_AGENT_ID : (agents[0]?.id ?? '')));

  // 全局项目目录：设置里的为准，存量智能体的 directory 作回退；草稿态 + 保存按钮。
  const [dirDraft, setDirDraft] = useState<string | null>(null);
  const [dirSaved, setDirSaved] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);
  const directory = dirDraft ?? storedDirectory;

  // 保存目录只校验格式（非空 + 服务机器上的绝对路径）；目录是否存在由「测试连接 / 保存」时的服务校验负责，
  // 服务端会顺便初始化目录（init=1），所以这里不发请求。
  const saveDirectory = () => {
    const next = directory.trim();
    if (!next) {
      setDirError(t('agent.directoryEmpty'));
      setDirSaved(false);
      return;
    }
    if (!/^\/|^[A-Za-z]:[\\/]/.test(next)) {
      setDirError(t('agent.v2DirRequired'));
      setDirSaved(false);
      return;
    }
    setDirError(null);
    setDirSaved(true);
    void settingsStorage.set(s => ({ ...s, agentDirectory: next }));
  };

  const isNameTaken = (name: string) => {
    const trimmed = name.trim();
    return !!trimmed && agents.some(a => a.name.trim() === trimmed);
  };
  // 新智能体先以草稿卡编辑，服务校验通过才落库：未配置完成的智能体不出现在面板下拉里。
  const [draft, setDraft] = useState<AgentConfig | null>(null);

  return (
    <section className="flex flex-col gap-6">
      <h2 className="sr-only">{t('settings.nav.agent')}</h2>
      <SettingsCard
        title={t('agent.defaultTitle')}
        description={builtin ? t('agent.defaultHint') : t('agent.defaultHintExternal')}
        className="flex flex-wrap items-center gap-x-8 gap-y-3">
        <label className="flex min-w-0 max-w-full items-center gap-3">
          <span className="text-nb-muted">{t('agent.default')}</span>
          <Select
            aria-label={t('agent.default')}
            className="min-w-0 sm:max-w-xs"
            value={defaultId}
            onChange={e => void settingsStorage.set(s => ({ ...s, defaultAgentId: e.target.value }))}>
            {builtin ? <option value="builtin">{t('agent.engineBuiltin')}</option> : null}
            {agents.map(a => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
        </label>
        <label className="flex min-w-0 max-w-full items-center gap-3">
          <span className="shrink-0 text-nb-muted">{t('agent.v2Directory')}</span>
          <Input
            aria-label={t('agent.v2Directory')}
            className="w-72 max-w-full"
            placeholder={suggestedDirectory()}
            value={directory}
            onChange={e => {
              setDirDraft(e.target.value);
              setDirSaved(false);
              setDirError(null);
            }}
          />
          <Button
            className="shrink-0"
            onClick={saveDirectory}
            disabled={!directory.trim() || directory.trim() === storedDirectory.trim()}>
            {t('agent.directorySave')}
          </Button>
        </label>
        {dirSaved && !dirError ? (
          <p className="text-sm text-emerald-700 dark:text-emerald-400" role="status">
            {t('agent.instructionsSaved')}
          </p>
        ) : null}
        {dirError ? (
          <p className="text-sm text-red-600" role="alert">
            {dirError}
          </p>
        ) : null}
        <p className="w-full text-xs text-nb-muted">{t('agent.directorySuggest', { example: suggestedDirectory() })}</p>
        <p className="w-full text-xs font-semibold text-red-600">{t('agent.directoryRules')}</p>
        <p className="w-full text-xs text-red-600">{t('agent.directoryWarning')}</p>
        {externalAgents.length ? (
          <div className="flex w-full flex-col gap-4 border-t border-nb-border pt-4">
            <SettingsRow label={t('settings.task.defaultAgent')} description={t('settings.task.defaultHint')}>
              <Select
                aria-label={t('settings.task.defaultAgent')}
                className="w-72 max-w-full"
                value={subagent?.id ?? ''}
                onChange={e => {
                  const first = e.target.value;
                  if (!first) return;
                  void settingsStorage.set(cur => ({
                    ...cur,
                    subagentAgentIds: [first, ...(cur.subagentAgentIds ?? []).filter(id => id !== first)],
                  }));
                }}>
                {externalAgents.map(a => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            </SettingsRow>
            {subagent ? (
              <SettingsRow label={t('settings.task.defaultModel')} description={t('settings.task.modelHint')}>
                <SubagentModelSelect agent={subagent} directory={storedDirectory} settings={settings} />
              </SettingsRow>
            ) : null}
            <SettingsRow label={t('settings.task.timeout')}>
              <Input
                aria-label={t('settings.task.timeout')}
                type="number"
                min={30}
                className="w-28"
                value={settings.subagentTimeoutSec ?? 300}
                onChange={e => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n) && n >= 30)
                    void settingsStorage.set(cur => ({ ...cur, subagentTimeoutSec: Math.round(n) }));
                }}
              />
            </SettingsRow>
            <SettingsRow label={t('settings.task.autoAllow')} description={t('settings.task.autoAllowHint')}>
              <Switch
                checked={settings.subagentAutoAllow ?? false}
                onChange={checked => void settingsStorage.set(cur => ({ ...cur, subagentAutoAllow: checked }))}
                aria-label={t('settings.task.autoAllow')}
              />
            </SettingsRow>
          </div>
        ) : null}
      </SettingsCard>
      <SettingsCard title={t('settings.nav.agent')} className="flex flex-col gap-4">
        {agents.length ? (
          <ul className="divide-y divide-nb-border border-y border-nb-border">
            {agents.map(agent => (
              <AgentCard
                key={agent.id}
                agent={agent}
                health={agentHealth[agent.id]}
                refreshHealth={refreshAgentHealth}
                directory={storedDirectory}
                isNameTaken={name => name.trim() !== agent.name.trim() && isNameTaken(name)}
                findSameAddress={(kind, u, excludeId) => {
                  const norm = (x: string) => x.trim().replace(/\/+$/, '');
                  return agents.find(a => a.id !== excludeId && a.kind === kind && norm(a.url) === norm(u));
                }}
                onRemove={() => {
                  const rest = agents.filter(a => a.id !== agent.id);
                  void agentsStorage.set(list => list.filter(a => a.id !== agent.id));
                  void agentKeysStorage.set(keys => {
                    const next = { ...keys };
                    delete next[agentKeyOf(agent.id)];
                    return next;
                  });
                  if (settings.defaultAgentId === agent.id)
                    void settingsStorage.set(s => ({
                      ...s,
                      defaultAgentId: builtin ? BUILTIN_AGENT_ID : (rest[0]?.id ?? ''),
                    }));
                }}
              />
            ))}
          </ul>
        ) : null}
        {draft ? (
          <ul className="divide-y divide-nb-border border-y border-nb-border">
            <AgentCard
              key="draft"
              draft
              agent={draft}
              directory={storedDirectory}
              isNameTaken={isNameTaken}
              findSameAddress={(kind, u, excludeId) => {
                const norm = (x: string) => x.trim().replace(/\/+$/, '');
                return agents.find(a => a.id !== excludeId && a.kind === kind && norm(a.url) === norm(u));
              }}
              refreshHealth={refreshAgentHealth}
              onRemove={() => setDraft(null)}
              onCreate={() => setDraft(null)}
            />
          </ul>
        ) : null}
        <AddAgent
          hasDraft={!!draft}
          onAdd={kind =>
            setDraft({
              id: newId(),
              kind,
              name: t(KIND_LABELS[kind]),
              url: kind === 'opencode-v1' ? 'http://127.0.0.1:14096' : defaultServiceUrl(),
            })
          }
        />
      </SettingsCard>
    </section>
  );
}
