// The first run: the welcome page, opened when the extension is installed. Three steps: what the agent does with a
// coach mark for Chrome's pin button; choosing a model (local or cloud, or Set it later); and three tips for safe use,
// with a row that allows the browser features.
// It uses Settings' type and cards, with the logo above the title.
import { Fragment, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { listModels, resolveProfile } from '@src/llm';
import type { ModelList, ProviderKind } from '@src/llm';
import { newId } from '@src/store/conversations';
import {
  saveAgent,
  agentsStorage,
  DEFAULT_SETTINGS,
  effectiveAgentDirectory,
  keysStorage,
  providersStorage,
  settingsStorage,
  type AgentConfig,
  type ModelEntry,
  type ProviderConfig,
} from '@src/store/settings';
import { Button, Input, Notice, Select } from '@src/ui/components';
import { SettingsCard, SettingsRow } from './SettingsCard';
import { BrowserFeaturesRow } from './BrowserFeaturesCard';
import { DirectoryProbeError, isDirectoryMissing, probeService, TransportError } from '@src/opencode-v2';
import { loadExternalProviders } from '@src/store/external-providers';
import { listProviders, probeV1Service } from '@src/opencode-v1';
import { useStorage } from '@src/ui/hooks';
import { setLanguage, t, useLanguage } from '@src/ui/i18n';
import type { MessageKey } from '@src/ui/i18n';
import { applyTheme } from '@src/ui/theme';
import { CheckIcon, EdgeExtensionsIcon, ExtensionsIcon, LogoMark, PinIcon, SlantedPinIcon } from '@src/ui/icons';
import { defaultServiceUrl, suggestedDirectory } from '@src/ui/platform';
import { KeyInput, KINDS, ListedCount, OriginFix } from './ProvidersSection';
import { listProblem, testModel } from './model-test';
import { externalResolution } from './external-resolution';

// 内置构建的三步是「欢迎 / 添加智能体或模型 / 使用建议」；只接外部智能体的构建没有模型入口，第二步只有智能体。
const BUILTIN_STEPS: MessageKey[] = ['welcome.step.welcome', 'welcome.step.agent', 'tips.title'];
const NO_PROVIDERS: ProviderConfig[] = [];
const PANEL_PATH = 'sidepanel.html';

export function Welcome() {
  const language = useLanguage();
  const settings = useStorage(settingsStorage, DEFAULT_SETTINGS);
  const providers = useStorage(providersStorage, NO_PROVIDERS);
  // 标签页标题跟随语言与品牌；HTML 里的 __MSG 占位符 Chrome 不会解析，标题由这里运行时给出。
  useEffect(() => {
    document.title = t('welcome.tabTitle');
  }, [language]);
  const STEPS = BUILTIN_STEPS;
  // Step 2's Next waits for a default model or an added agent; until then, Set it later goes on (built-in only).
  // 一个模型就算数：测试不通过工具调用的模型也已添加，运行时另有提示。
  const hasModel = providers.some(p => p.models.length > 0);
  const [step, setStep] = useState(0);
  const [agentAdded, setAgentAdded] = useState(false);
  /** 外置模型解析状态：完成（成败均算）才解锁「下一步」的外置通路。 */
  const [resolutionDone, setResolutionDone] = useState(false);
  const [resolutionCount, setResolutionCount] = useState(0);
  const [resolutionStatus, setResolutionStatus] = useState<'ok' | 'empty' | 'error'>('empty');
  const [resolutionFrom, setResolutionFrom] = useState('');
  const resolutionSequence = useRef(0);
  /** 手动模型区折叠开关：默认收起；解析完成但无可用模型时自动展开。 */
  const [modelsOpen, setModelsOpen] = useState(false);
  const tabId = useRef<number | undefined>();
  useEffect(() => void setLanguage(settings.uiLanguage), [settings.uiLanguage]);
  useEffect(() => applyTheme(settings.theme), [settings.theme]);
  useEffect(() => {
    void chrome.tabs.getCurrent().then(tab => (tabId.current = tab?.id));
  }, []);

  const finish = () => {
    // The panel opens on this tab inside the click: sidePanel.open needs the user's gesture.
    const id = tabId.current;
    if (id !== undefined) {
      void chrome.sidePanel.setOptions({ tabId: id, path: PANEL_PATH, enabled: true });
      chrome.sidePanel.open({ tabId: id }).catch(() => undefined);
    }
    void settingsStorage.set(s => ({ ...s, onboarded: true }));
  };

  return (
    <div className="nb-wave min-h-full">
      <div className="mx-auto flex min-h-full max-w-2xl flex-col gap-6 p-6 sm:pt-12">
        <LogoMark size={30} className="self-start" />
        <h1 className="font-serif text-[28px] font-normal leading-tight">{t('welcome.title')}</h1>
        <ol aria-label={t('welcome.steps')} className="flex flex-wrap gap-1">
          {STEPS.map((label, i) => (
            <li
              key={label}
              aria-current={i === step ? 'step' : undefined}
              // Not clickable: the open step on a white pill with a soft blue ring and blue text.
              className={`rounded-lg px-3 py-2 text-[15px] ${i === step ? 'bg-nb-bg font-medium text-nb-link ring-1 ring-nb-accent/30' : 'text-nb-muted'}`}>
              {i + 1}. {t(label)}
            </li>
          ))}
        </ol>
        <main className="flex flex-col gap-6 text-[15px] leading-relaxed">
          <h2 className="text-xl font-semibold leading-tight">
            {step === 1 ? t('welcome.agentHeading') : t(STEPS[step])}
          </h2>
          {step === 0 ? <WelcomeStep /> : step === 2 ? <TipsStep /> : null}
          {/* 合并后的「配置智能体」步：外置接入为主，内置模型折叠为辅。Kept mounted after Next/Back. */}
          <div className={step === 1 ? 'flex flex-col gap-6' : 'hidden'}>
            <Notice tone="ok">
              <span className="whitespace-pre-line">{t('welcome.externalIntro')}</span>
            </Notice>
            <AgentQuickAdd
              onAdded={agent => {
                setAgentAdded(true);
                setResolutionDone(false);
                const sequence = ++resolutionSequence.current;
                // 配置成功即把外置订阅里的可用模型转成内置 provider（幂等）；成败均算「已出结果」。
                void loadExternalProviders(agent)
                  .then(r => {
                    if (sequence !== resolutionSequence.current) return;
                    const result = externalResolution(r);
                    setResolutionDone(true);
                    setResolutionStatus(result.status);
                    setResolutionCount(result.count);
                    setResolutionFrom(agent.name);
                  })
                  .catch(() => {
                    if (sequence !== resolutionSequence.current) return;
                    setResolutionDone(true);
                    setResolutionStatus('error');
                    setResolutionCount(0);
                    setResolutionFrom(agent.name);
                  });
              }}
            />
            {agentAdded && resolutionDone ? (
              resolutionStatus === 'ok' ? (
                <div
                  className="flex items-center gap-2 rounded-lg bg-emerald-50 p-2 text-xs text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400"
                  role="status">
                  {t('welcome.resolutionOk', { count: resolutionCount, name: resolutionFrom })}
                </div>
              ) : (
                <div
                  className="flex items-center gap-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-700 dark:bg-amber-950/40 dark:text-amber-400"
                  role="status">
                  {t(resolutionStatus === 'empty' ? 'welcome.resolutionEmpty' : 'welcome.resolutionFail', {
                    name: resolutionFrom,
                  })}
                </div>
              )
            ) : null}
            {/* 手动模型区：默认折叠；解析完成但无可用模型时自动展开（用户仍可手动添加）。 */}
            <div className="flex flex-col gap-2">
              <button
                type="button"
                className="flex items-center gap-1 self-start text-sm text-nb-link"
                onClick={() => setModelsOpen(o => !o)}
                aria-expanded={modelsOpen}>
                <span aria-hidden>{modelsOpen ? '▾' : '▸'}</span>
                {t('welcome.manualModels')}
              </button>
              <div className={modelsOpen ? 'flex flex-col gap-2' : 'hidden'}>
                {hasModel ? null : (
                  <p className="text-sm text-amber-700 dark:text-amber-400">{t('welcome.needModel')}</p>
                )}
                <p className="text-sm text-nb-muted">{t('welcome.orProvider')}</p>
                <ModelStep />
              </div>
            </div>
          </div>
        </main>
        <div className="flex justify-between">
          {step > 0 ? <Button onClick={() => setStep(step - 1)}>{t('welcome.back')}</Button> : <span />}
          {step < STEPS.length - 1 ? (
            <div className="flex gap-2">
              <Button
                variant="primary"
                disabled={step === 1 && !(hasModel || (agentAdded && resolutionDone))}
                onClick={() => setStep(step + 1)}>
                {t('welcome.next')}
              </Button>
            </div>
          ) : (
            <Button variant="primary" onClick={finish}>
              {t('welcome.finish')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/** Whether the action is on the toolbar; checked again every two seconds while the step is shown. */
function usePinned(): boolean | null {
  const [pinned, setPinned] = useState<boolean | null>(null);
  useEffect(() => {
    const check = () =>
      void chrome.action
        .getUserSettings()
        .then(s => setPinned(s.isOnToolbar))
        .catch(() => setPinned(null));
    check();
    const timer = setInterval(check, 2000);
    return () => clearInterval(timer);
  }, []);
  return pinned;
}

/**
 * 引导第 2 步的本机 OpenCode 表单：地址 + 项目目录，保存后新建对话即由它回答。
 * 目录需已存在（OpenCode 的 location 会按原样解析）；保存时向服务确认一次并回显解析结果。
 */
type AgentKind = AgentConfig['kind'];

const KIND_LABELS: Record<AgentKind, MessageKey> = {
  'opencode-v2': 'agent.kindV2',
  'opencode-v1': 'agent.kindV1',
};
const KIND_HINTS: Record<AgentKind, MessageKey> = {
  'opencode-v2': 'welcome.kindV2Hint',
  'opencode-v1': 'welcome.kindV1Hint',
};

/** 每种类型的默认名称与默认服务地址（欢迎页表单的类型联动用）。 */
const KIND_DEFAULT_NAME: Record<AgentKind, string> = {
  'opencode-v2': "OpenCode V2",
  'opencode-v1': "OpenCode V1",
};
// 惰性取值：避免模块顶层跨模块调用（加载顺序问题）。
const kindDefaultUrl = (k: AgentKind): string => (k === 'opencode-v1' ? 'http://127.0.0.1:14096' : defaultServiceUrl());

function AgentQuickAdd({ onAdded }: { onAdded: (agent: AgentConfig) => void }) {
  const [kind, setKind] = useState<AgentKind>('opencode-v2');
  const [name, setName] = useState(KIND_DEFAULT_NAME['opencode-v2']);
  const [url, setUrl] = useState(kindDefaultUrl('opencode-v2'));
  const settings = useStorage(settingsStorage, DEFAULT_SETTINGS);
  const agents = useStorage(agentsStorage, []);
  const [directoryDraft, setDirectory] = useState<string | null>(null);
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.userAgent;
  const directory =
    directoryDraft ?? (effectiveAgentDirectory(settings, agents) || (/Mac|Linux/i.test(platform) ? '/tmp' : ''));
  const [password, setPassword] = useState('');
  const [username, setUsername] = useState('opencode');
  const [saved, setSaved] = useState(false);
  /** 子代理部署校验：null=未部署，true=引擎已识别，false=未识别（task 委托将回落默认 agent）。 */
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  /** 切换类型：名称/地址若还是另一类型的默认值，就跟着换成当前类型的默认（用户改过的保持不动）。 */
  const switchKind = (next: AgentKind) => {
    if (next === kind) return;
    const previous = kind;
    setKind(next);
    setPassword('');
    const urlIsUntouched = !url.trim() || url.trim() === kindDefaultUrl(previous);
    if (urlIsUntouched) setUrl(kindDefaultUrl(next));
    if (name.trim() === KIND_DEFAULT_NAME[previous] || !name.trim()) setName(KIND_DEFAULT_NAME[next]);
  };

  // 使用此智能体：先对服务做一次完整校验（服务可达 + 目录存在），全部通过才落盘并放行下一步。
  const save = async () => {
    setError(null);
    if (!url.trim() || !directory.trim()) {
      setError(t('welcome.agentRequired'));
      return;
    }
    setSaving(true);
    try {
      const servicePassword = kind === 'opencode-v1' ? password : password.trim();
      const options = {
        baseUrl: url,
        timeoutMs: 8000,
        username,
        signal: AbortSignal.timeout(8000),
        ...(servicePassword ? { password: servicePassword } : {}),
      };
      let v1NoModels = false;
      if (kind === 'opencode-v1') {
        // 目录级校验（health + /path 初始化目录）。凭据可能存在服务端的 auth.json；
        // 暂无模型也不拦添加，仅琥珀色预警（运行时由服务侧校验）。
        await probeV1Service({ ...options, directory: directory.trim() });
        const providers = await listProviders({ ...options, directory: directory.trim() });
        if (!providers.some(p => p.models.length > 0)) v1NoModels = true;
      } else {
        // 目录级探活（info 带 x-opencode-directory；unknown 先经 /api/location 初始化再重查，loading 轮询）。
        try {
          await probeService({ ...options, directory: directory.trim() });
        } catch (probeError) {
          if (isDirectoryMissing(probeError)) throw new Error(t('agent.v2DirMissing', { dir: directory.trim() }));
          if (probeError instanceof DirectoryProbeError)
            throw new Error(t('agent.v2DirInitFailed', { reason: probeError.reason }));
          if (probeError instanceof TransportError) {
            if (probeError.status === 401 || probeError.status === 403) throw new Error(t('agent.v2BadPassword'));
            throw new Error(t('agent.v2Unreachable'));
          }
          const raw = probeError instanceof Error ? probeError.message : '';
          if (/absolute directory/i.test(raw)) throw new Error(t('agent.v2DirRequired'));
          throw probeError;
        }
      }
      const config: AgentConfig = {
        id: newId(),
        kind,
        name: name.trim() || KIND_DEFAULT_NAME[kind],
        url: url.trim(),
        directory: directory.trim(),
        ...(kind === 'opencode-v1' ? { username: username || 'opencode' } : {}),
      };
      // 名称不能重复（地址可以，多个智能体可指向同一服务）；项目目录是全局设置，一次写入。
      const list = await agentsStorage.get();
      if (list.some(a => a.name.trim() && a.name.trim() === config.name)) {
        setError(t('agent.nameDuplicate'));
        return;
      }
      await saveAgent(config, servicePassword);
      await settingsStorage.set(s => ({ ...s, defaultAgentId: config.id, agentDirectory: directory.trim() }));
      if (v1NoModels) setError(t('agent.v1NoModel'));
      setSaved(true);
      onAdded(config);
      // 子代理定义即时部署并验证识别（task 委托依赖它；失败不阻塞添加，仅提示）。
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e).slice(0, 160));
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      {/* 类型卡片：独立一层，与「选择一个模型」的本地/云端同款，点卡片即选 */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label={t('welcome.agentKind')}>
        {(['opencode-v2', 'opencode-v1'] as AgentKind[]).map(k => (
          <button
            key={k}
            type="button"
            role="radio"
            aria-checked={kind === k}
            className={`flex flex-col gap-1 rounded-xl border bg-nb-bg px-5 py-4 text-left transition-colors ${kind === k ? 'border-nb-accent ring-2 ring-nb-accent/20' : 'border-nb-border hover:border-nb-accent/40'}`}
            onClick={() => switchKind(k)}>
            <span className="text-base">{t(KIND_LABELS[k])}</span>
            <span className="text-sm leading-relaxed text-nb-muted">{t(KIND_HINTS[k])}</span>
          </button>
        ))}
      </div>
      {/* 选中类型的配置卡：提示框 + 表单 */}
      <div className="flex flex-col gap-2 rounded-xl border border-nb-border bg-nb-bg p-3">
        <Notice tone="ok">
          <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm leading-relaxed">
            {kind === 'opencode-v1' ? (
              <>
                <li>{t('agent.hintV1Running')}</li>
              </>
            ) : (
              <>
                <li>{t('agent.hintRunning')}</li>
                <li>{t('agent.hintServiceList')}</li>
              </>
            )}
          </ul>
        </Notice>
        <label className="flex items-center gap-3">
          <span className="w-28 shrink-0 text-nb-muted">{t('welcome.agentName')}</span>
          <Input
            aria-label={t('welcome.agentName')}
            className="flex-1"
            value={name}
            onChange={e => setName(e.target.value)}
          />
        </label>
        <label className="flex items-center gap-3">
          <span className="w-28 shrink-0 text-nb-muted">{t('welcome.agentUrl')}</span>
          <Input
            aria-label={t('welcome.agentUrl')}
            className="flex-1"
            value={url}
            onChange={e => {
              setUrl(e.target.value);
              setPassword('');
            }}
          />
        </label>
        {kind === 'opencode-v1' ? (
          <label className="flex items-center gap-3">
            <span className="w-28 shrink-0 text-nb-muted">{t('agent.serviceUsername')}</span>
            <Input
              aria-label={t('agent.serviceUsername')}
              className="flex-1"
              value={username}
              onChange={e => {
                setUsername(e.target.value);
                setPassword('');
              }}
            />
          </label>
        ) : null}
        {(
          <label className="flex items-center gap-3">
            <span className="w-28 shrink-0 text-nb-muted">{t('agent.v2Password')}</span>
            <KeyInput
              label={t('agent.v2Password')}
              aria-label={t('agent.v2Password')}
              className="flex-1"
              value={password}
              onChange={setPassword}
            />
          </label>
        )}
      </div>
      <div className="flex flex-col gap-2 rounded-xl border border-nb-border bg-nb-bg p-3">
        <h3 className="text-base font-semibold">{t('welcome.directoryTitle')}</h3>
        <p className="text-sm text-nb-muted">{t('welcome.directoryHint')}</p>
        <label className="flex items-center gap-3">
          <span className="w-28 shrink-0 text-nb-muted">{t('welcome.agentDirectory')}</span>
          <Input
            aria-label={t('welcome.agentDirectory')}
            className="flex-1"
            placeholder={suggestedDirectory()}
            value={directory}
            onChange={e => setDirectory(e.target.value)}
          />
        </label>
      </div>
      <div className="flex items-center justify-end">
        <Button variant="primary" onClick={() => void save()} disabled={saving}>
          {saving ? t('agent.v2Testing') : t('welcome.useThisAgent')}
        </Button>
      </div>
      {error ? <p className="text-sm text-red-600">{error}</p> : null}
      {saved ? (
        <div className="flex items-center gap-2 rounded-lg bg-emerald-50 p-2 text-sm text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400">
          <CheckIcon size={14} />
          <span>{t('welcome.agentAdded')}</span>
        </div>
      ) : null}
    </>
  );
}

/** A few typical tasks, shown on the first step. */
/** 平台建议目录：用户机器系统的公共目录（存在且可写），作为没有任何信息时的默认预填。 */
const EXAMPLES: MessageKey[] = ['welcome.example.summary', 'welcome.example.form', 'welcome.example.research'];

/** Edge draws its Extensions button and its pin differently: another puzzle piece, and the pin slanted. */
const IS_EDGE =
  (navigator as Navigator & { userAgentData?: { brands: Array<{ brand: string }> } }).userAgentData?.brands.some(
    b => b.brand === 'Microsoft Edge',
  ) ?? /\bEdg\//.test(navigator.userAgent);
const ICON_CLASS = 'mx-0.5 inline-block align-[-3px]';
const PIN_ICONS: Record<string, ReactNode> = {
  extensions: IS_EDGE ? <EdgeExtensionsIcon className={ICON_CLASS} /> : <ExtensionsIcon className={ICON_CLASS} />,
  pin: IS_EDGE ? <SlantedPinIcon className={ICON_CLASS} /> : <PinIcon className={ICON_CLASS} />,
};

/** A string with `{name}` placeholders replaced by icons. */
function withIcons(text: string, icons: Record<string, ReactNode>): ReactNode[] {
  return text.split(/\{(\w+)\}/).map((part, i) => (i % 2 ? <Fragment key={i}>{icons[part]}</Fragment> : part));
}

function WelcomeStep() {
  const pinned = usePinned();
  return (
    <>
      <p>{t('welcome.intro')}</p>
      <div>
        <p>{t('welcome.examples')}</p>
        <ul className="mt-2 flex list-disc flex-col gap-1 pl-5">
          {EXAMPLES.map(key => (
            <li key={key}>{t(key)}</li>
          ))}
        </ul>
      </div>
      {/* The coach mark, until the action is pinned: it points at the top right, where the Extensions button is. */}
      {pinned ? null : (
        <div
          role="note"
          className="fixed right-4 top-2 z-10 flex max-w-xs items-start gap-2 rounded-xl border border-nb-accent bg-nb-bg p-3 text-sm shadow-pop">
          <span className="motion-safe:animate-bounce" aria-hidden>
            ↗
          </span>
          <span className="flex flex-col gap-0.5">
            <span className="font-semibold">{t('welcome.pin.title')}</span>
            <span>{withIcons(t('welcome.pin.body'), PIN_ICONS)}</span>
          </span>
        </div>
      )}
    </>
  );
}

/** Three tips for safe use, as cards: a title and a short line each. */
const TIPS: Array<{ title: MessageKey; body: MessageKey }> = [
  { title: 'tips.familiar.title', body: 'tips.familiar.body' },
  { title: 'tips.profile.title', body: 'tips.profile.body' },
  { title: 'tips.avoid.title', body: 'tips.avoid.body' },
];

function TipsStep() {
  return (
    <>
      <p>{t('tips.intro')}</p>
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {TIPS.map(tip => (
          <li key={tip.title} className="flex flex-col gap-1 rounded-xl border border-nb-border bg-nb-bg px-5 py-4">
            <h3 className="text-base font-semibold">{t(tip.title)}</h3>
            <p className="text-sm leading-relaxed text-nb-muted">{t(tip.body)}</p>
          </li>
        ))}
      </ul>
      {/* Its own button: Open the panel uses its click to open the side panel. Skipping it is fine. */}
      <SettingsCard>
        <BrowserFeaturesRow />
      </SettingsCard>
    </>
  );
}
/** Step 2's model half: pick local or cloud, connect, test, and take the model as the default. */
function ModelStep() {
  const [choice, setChoice] = useState<'local' | 'cloud' | null>(null);
  const options: Array<{ id: 'local' | 'cloud'; label: MessageKey; hint: MessageKey }> = [
    { id: 'local', label: 'welcome.model.local', hint: 'welcome.model.localHint' },
    { id: 'cloud', label: 'welcome.model.cloud', hint: 'welcome.model.cloudHint' },
  ];
  return (
    <>
      <p>{t('welcome.model.intro')}</p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label={t('welcome.step.model')}>
        {options.map(o => (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={choice === o.id}
            className={`flex flex-col gap-1 rounded-xl border bg-nb-bg px-5 py-4 text-left transition-colors ${choice === o.id ? 'border-nb-accent ring-2 ring-nb-accent/20' : 'border-nb-border hover:border-nb-accent/40'}`}
            onClick={() => setChoice(o.id)}>
            <span className="text-base">{t(o.label)}</span>
            <span className="text-sm leading-relaxed text-nb-muted">{t(o.hint)}</span>
          </button>
        ))}
      </div>
      {choice ? <ModelSetup key={choice} local={choice === 'local'} /> : null}
    </>
  );
}

const LOCAL: ProviderKind[] = ['ollama', 'lmstudio'];
// The cloud providers in the welcome page's order, OpenAI first.
const CLOUD: ProviderKind[] = ['openai-compatible'];

/** Connect to a server or a provider, pick a model, test its tool calling and make it the default. */
function ModelSetup({ local }: { local: boolean }) {
  const kinds = (local ? LOCAL : CLOUD).map(kind => KINDS.find(k => k.kind === kind)!);
  const [kind, setKind] = useState<ProviderKind>(kinds[0].kind);
  const info = kinds.find(k => k.kind === kind)!;
  const [baseUrl, setBaseUrl] = useState(info.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [newModel, setNewModel] = useState('');
  const [found, setFound] = useState<ModelList | null>(null);
  const [showAll, setShowAll] = useState(false);
  const listed = found && (showAll ? [...found.models, ...found.hidden] : found.models);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [listing, setListing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [problem, setProblem] = useState<{ originRefused: boolean; message: string } | null>(null);
  const [result, setResult] = useState<{ model: string; toolCalling: boolean; window?: number } | null>(null);
  // OpenAI-compatible 没有内置端点，云端的地址就是表单里填的这一个；本地的地址同样来自表单。
  const base = baseUrl.trim();

  const connect = async () => {
    setBusy(true);
    setListing(true);
    setProblem(null);
    setResult(null);
    try {
      const list = await listModels({ kind, apiKey, baseUrl: base });
      setFound(list);
      // When every model is hidden, the list shows them all rather than look empty.
      setShowAll(!list.models.length);
      setName(list.models[0] ?? list.hidden[0] ?? '');
    } catch (error) {
      setProblem(listProblem(error, local));
      // A cloud provider that cannot list models can still take a typed name.
      setFound(local ? null : { models: [], hidden: [] });
    } finally {
      setBusy(false);
      setListing(false);
    }
  };

  const addModel = async (typed: string) => {
    const model = typed.trim();
    if (!model) return;
    setBusy(true);
    setAdding(true);
    setProblem(null);
    setResult(null);
    // The whole test: the model's API, then the probes.
    const test = await testModel({ id: '', kind, name: '', baseUrl: base, models: [] }, model, apiKey, true);
    const tested = test.result!;
    if (!tested.ok) {
      setProblem({ originRefused: !!tested.originRefused && local, message: tested.error ?? '' });
      setBusy(false);
      return;
    }
    const detected = test.patch.detectedContext;
    // One provider per kind and address: a second model joins the first's card.
    const existing = (await providersStorage.get()).find(p => p.kind === kind && (p.baseUrl ?? '') === (base ?? ''));
    const provider: ProviderConfig = existing ?? {
      id: newId(),
      kind,
      name: info.label,
      ...(base ? { baseUrl: base } : {}),
      models: [],
    };
    const at = new Date().toISOString();
    const entry: ModelEntry = {
      name: model,
      noToolCalling: !tested.toolCalling,
      ...(detected ? { detectedContext: detected, detectedLoaded: !!test.patch.detectedLoaded } : {}),
      ...(test.patch.fromApi ? { fromApi: test.patch.fromApi } : {}),
      ...(test.patch.tested ? { tested: { ...test.patch.tested, at } } : {}),
    };
    await providersStorage.set(list => [
      ...list.filter(p => p.id !== provider.id),
      { ...provider, models: [...provider.models.filter(m => m.name !== model), entry] },
    ]);
    if (apiKey) await keysStorage.set(k => ({ ...k, [provider.id]: apiKey }));
    if (tested.toolCalling) {
      await settingsStorage.set(s => ({ ...s, defaultModel: { providerId: provider.id, model } }));
    }
    const window =
      detected ?? (local ? undefined : resolveProfile({ kind, modelName: model, baseUrl: base }).contextWindow);
    setResult({ model, toolCalling: tested.toolCalling, window });
    setBusy(false);
    setAdding(false);
  };

  return (
    <SettingsCard className="flex flex-col gap-6">
      {!local ? <Notice tone="ok">{t('models.keysNote')}</Notice> : null}
      {local ? (
        <SettingsRow label={t('welcome.model.server')}>
          <Select
            aria-label={t('welcome.model.server')}
            value={kind}
            onChange={e => {
              const next = e.target.value as ProviderKind;
              setKind(next);
              setBaseUrl(KINDS.find(k => k.kind === next)?.baseUrl ?? '');
              setFound(null);
              setProblem(null);
              setResult(null);
            }}>
            {kinds.map(k => (
              <option key={k.kind} value={k.kind}>
                {k.label}
              </option>
            ))}
          </Select>
        </SettingsRow>
      ) : null}
      {/* 云端照设置页 OpenAI-compatible 的表单：API 密钥 → 服务器地址 → 模型名称（添加 / 列出模型）；本地仍是连接后选择。 */}
      {!local ? (
        <SettingsRow label={t('models.apiKey')}>
          <KeyInput label={t('models.apiKey')} className="w-72 max-w-full" value={apiKey} onChange={setApiKey} />
        </SettingsRow>
      ) : null}
      <SettingsRow label={t('models.baseUrl')}>
        <Input
          aria-label={t('models.baseUrl')}
          className="w-72 max-w-full"
          value={baseUrl}
          onChange={e => setBaseUrl(e.target.value)}
        />
      </SettingsRow>
      {local ? (
        <Button className="self-end" disabled={busy || !baseUrl.trim()} onClick={() => void connect()}>
          {busy && !listed ? t('welcome.model.connecting') : t('welcome.model.connect')}
        </Button>
      ) : null}
      {local && listed ? (
        <SettingsRow
          label={t('welcome.model.choose')}
          description={
            found ? <ListedCount list={found} showAll={showAll} onShowAll={() => setShowAll(true)} /> : undefined
          }>
          {listed.length ? (
            <Select aria-label={t('welcome.model.choose')} value={name} onChange={e => setName(e.target.value)}>
              {listed.map(n => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </Select>
          ) : (
            <Input
              aria-label={t('welcome.model.choose')}
              placeholder={t('welcome.model.typeName')}
              value={name}
              onChange={e => setName(e.target.value)}
            />
          )}
        </SettingsRow>
      ) : null}
      {local && listed ? (
        <Button
          className="self-end"
          variant="primary"
          disabled={busy || !name.trim()}
          onClick={() => void addModel(name)}>
          {busy ? t('models.testing') : t('welcome.model.use')}
        </Button>
      ) : null}
      {!local ? (
        <SettingsRow label={t('models.model')}>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label={t('models.addModel')}
              className="w-48"
              list="welcome-cloud-models"
              placeholder={t('models.modelNamePlaceholder')}
              value={newModel}
              onChange={e => setNewModel(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') void addModel(newModel);
              }}
            />
            <datalist id="welcome-cloud-models">
              {(found ? (showAll ? [...found.models, ...found.hidden] : found.models) : []).map(n => (
                <option key={n} value={n} />
              ))}
            </datalist>
            <Button
              variant="primary"
              disabled={adding || busy || !newModel.trim()}
              onClick={() => void addModel(newModel)}>
              {adding ? t('models.testing') : t('common.add')}
            </Button>
            <Button disabled={listing || busy} onClick={() => void connect()}>
              {listing ? t('models.listing') : t('models.fetchModels')}
            </Button>
            {found ? <ListedCount list={found} showAll={showAll} onShowAll={() => setShowAll(true)} /> : null}
          </div>
        </SettingsRow>
      ) : null}
      {!local && newModel.trim() && found && ![...found.models, ...found.hidden].includes(newModel.trim()) ? (
        <p className="text-nb-muted">{t('models.addHint')}</p>
      ) : null}
      {listed && !listed.length && local ? <Notice tone="warn">{t('welcome.model.noneListed')}</Notice> : null}
      {problem ? (
        problem.originRefused ? (
          <OriginFix kind={kind} />
        ) : (
          <Notice tone="error">{problem.message}</Notice>
        )
      ) : null}
      {result ? (
        result.toolCalling ? (
          <>
            <Notice tone="ok">{t('welcome.model.ready', { model: result.model })}</Notice>
            {local && (result.window ?? 0) < 16_384 ? (
              <Notice tone="warn">
                {result.window
                  ? t('welcome.model.small', { tokens: result.window.toLocaleString() })
                  : t('welcome.model.smallUnknown')}
              </Notice>
            ) : null}
          </>
        ) : (
          <Notice tone="warn">{t('welcome.model.noTools', { model: result.model })}</Notice>
        )
      ) : null}
    </SettingsCard>
  );
}
