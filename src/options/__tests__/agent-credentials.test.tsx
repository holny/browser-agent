import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type * as React from 'react';
import type * as ProviderComponents from '../ProvidersSection';
import type * as Components from '@src/ui/components';
import type * as V2 from '@src/opencode-v2';
import type * as V1 from '@src/opencode-v1';
import { AgentSection } from '../AgentSection';
import { Welcome } from '../Welcome';
import {
  agentKeyOf,
  agentKeysStorage,
  agentsStorage,
  bindAgentPassword,
  resolveAgentPassword,
  settingsStorage,
  type AgentConfig,
} from '@src/store/settings';
import { probeService } from '@src/opencode-v2';
import { probeV1Service } from '@src/opencode-v1';
import { t } from '@src/ui/i18n';

const state = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  inputs: new Map<string, React.ComponentProps<'input'>>(),
  buttons: new Map<string, React.ComponentProps<'button'>>(),
  agents: [] as AgentConfig[],
  keys: {} as Record<string, string>,
  directory: '/synthetic-project',
  healthDirectories: [] as string[],
}));

vi.mock('react', async importOriginal => ({
  ...(await importOriginal<typeof React>()),
  useState: (initial: unknown) => {
    const index = state.cursor++;
    if (!(index in state.slots)) state.slots[index] = initial;
    return [state.slots[index], (value: unknown) => (state.slots[index] = value)];
  },
}));
vi.mock('@src/ui/hooks', () => ({
  useStorage: (storage: unknown, fallback: unknown) => {
    if (storage === agentsStorage) return state.agents;
    if (storage === agentKeysStorage) return state.keys;
    if (storage === settingsStorage) return { agentDirectory: state.directory };
    return fallback;
  },
}));
vi.mock('@src/ui/agent-health', () => ({
  useAgentHealth: (agents: Array<{ directory: string }>) => {
    state.healthDirectories = agents.map(agent => agent.directory);
    return { health: {}, refresh: () => undefined };
  },
}));
vi.mock('../ProvidersSection', async importOriginal => ({
  ...(await importOriginal<typeof ProviderComponents>()),
  ChoiceMenu: () => null,
}));
vi.mock('@src/ui/components', async importOriginal => ({
  ...(await importOriginal<typeof Components>()),
  Input: (props: React.ComponentProps<'input'>) => {
    state.inputs.set(props['aria-label']!, props);
    return <input {...props} />;
  },
  Button: (props: React.ComponentProps<'button'>) => {
    const text = Array.isArray(props.children)
      ? props.children.filter(child => typeof child === 'string').join('')
      : props.children;
    if (typeof text === 'string') state.buttons.set(text, props);
    return null;
  },
}));
vi.mock('@src/opencode-v2', async importOriginal => ({
  ...(await importOriginal<typeof V2>()),
  probeService: vi.fn().mockResolvedValue({ version: 'fixture' }),
}));
vi.mock('@src/opencode-v1', async importOriginal => ({
  ...(await importOriginal<typeof V1>()),
  probeV1Service: vi.fn().mockResolvedValue({ version: 'fixture' }),
  listProviders: vi.fn().mockResolvedValue([]),
}));
vi.mock('@src/store/external-providers', () => ({ loadExternalProviders: vi.fn().mockResolvedValue([]) }));

function render(welcome = false) {
  state.cursor = 0;
  state.inputs.clear();
  return renderToStaticMarkup(welcome ? <Welcome /> : <AgentSection />);
}

function edit(label: string, value: string) {
  state.inputs.get(label)!.onChange!({ target: { value } } as never);
  render();
}

async function save() {
  state.buttons.get(t('agent.save'))!.onClick!({} as never);
  await vi.waitFor(() => expect(agentsStorage.set).toHaveBeenCalled());
}

beforeEach(() => {
  state.slots = [];
  state.inputs.clear();
  state.buttons.clear();

  state.directory = '/synthetic-project';
  state.agents = [{ id: 'fixture', kind: 'opencode-v1', name: 'Fixture', url: 'http://fixture.invalid:4096' }];
  state.keys = { [agentKeyOf('fixture')]: bindAgentPassword(state.agents[0], 'synthetic-password') };
  vi.spyOn(agentKeysStorage, 'set').mockImplementation(async update => {
    state.keys = typeof update === 'function' ? await update(state.keys) : update;
  });
  vi.spyOn(agentsStorage, 'set').mockImplementation(async update => {
    state.agents = typeof update === 'function' ? await update(state.agents) : update;
  });
  vi.spyOn(agentsStorage, 'get').mockImplementation(async () => state.agents);
  vi.spyOn(settingsStorage, 'set').mockResolvedValue(undefined);
});

it('uses the first nonblank legacy directory for all health checks and updates globally', () => {
  state.directory = '';
  state.agents = [
    { id: 'first', kind: 'opencode-v1', name: 'First', url: 'http://localhost:4096', directory: '   ' },
    { id: 'second', kind: 'opencode-v2', name: 'Second', url: 'http://localhost:4097', directory: '/first' },
    { id: 'third', kind: 'opencode-v1', name: 'Third', url: 'http://localhost:4098', directory: '/other' },
  ];
  render();
  expect(state.healthDirectories).toEqual(['/first', '/first', '/first']);
  state.directory = '/new';
  render();
  expect(state.healthDirectories).toEqual(['/new', '/new', '/new']);
});

it('initializes the welcome shared directory from the first legacy agent and keeps it when switching engines', () => {
  state.directory = '';
  state.agents = [
    { id: 'first', kind: 'opencode-v1', name: 'First', url: 'http://localhost:4096', directory: '/first' },
    { id: 'second', kind: 'opencode-v2', name: 'Second', url: 'http://localhost:4097', directory: '/second' },
  ];
  render(true);
  expect(state.inputs.get(t('welcome.agentDirectory'))!.value).toBe('/first');
  const kindSlot = state.slots.indexOf('opencode-v2');
  state.slots[kindSlot] = 'opencode-v1';
  render(true);
  expect(state.inputs.get(t('welcome.agentDirectory'))!.value).toBe('/first');
  state.directory = '/changed';
  render(true);
  expect(state.inputs.get(t('welcome.agentDirectory'))!.value).toBe('/changed');
});

it.each(
  [
      ['macOS', 'Windows NT 10.0', '/tmp'],
      ['Linux', 'Windows NT 10.0', '/tmp'],
      ['Windows', 'Macintosh', ''],
      [undefined, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', '/tmp'],
      [undefined, 'Mozilla/5.0 (X11; Linux x86_64)', '/tmp'],
      [undefined, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', ''],
  ].map(([platform, userAgent, expected]) => ({ platform, userAgent, expected })),
)('prefills only an existing platform directory: $platform / $userAgent', test => {

  state.directory = '';
  state.agents = [];
  vi.stubGlobal('navigator', {
    userAgentData: test.platform ? { platform: test.platform } : undefined,
    userAgent: test.userAgent,
  });
  render(true);
  const input = state.inputs.get(t('welcome.agentDirectory'))!;
  expect(input.value).toBe(test.expected);
  expect(input.placeholder).toBeTruthy();
});

it('keeps one separate shared directory card below service fields', () => {

  const markup = render(true);
  const directoryLabel = markup.indexOf(`aria-label="${t('welcome.agentDirectory')}"`);
  expect(directoryLabel).toBeGreaterThan(markup.indexOf(`aria-label="${t('welcome.agentName')}"`));
  expect(directoryLabel).toBeGreaterThan(markup.indexOf(`aria-label="${t('welcome.agentUrl')}"`));
  expect(markup.match(new RegExp(`aria-label="${t('welcome.agentDirectory')}"`, 'g'))).toHaveLength(1);
  expect(markup).toMatch(
    /<div class="[^"]*rounded-xl[^"]*bg-nb-bg[^"]*"><h3[^>]*>[^<]+<\/h3><p[^>]*>[^<]+<\/p><label[^>]*>[^]*?aria-label="Project directory"[^]*?<\/label><\/div>/,
  );
});

it(
  'preserves saved and edited directories on reload',
  () => {

    vi.stubGlobal('navigator', { userAgentData: { platform: 'macOS' }, userAgent: 'Macintosh' });
    render(true);
    expect(state.inputs.get(t('welcome.agentDirectory'))!.value).toBe('/synthetic-project');
    state.slots = [];
    render(true);
    expect(state.inputs.get(t('welcome.agentDirectory'))!.value).toBe('/synthetic-project');
    state.inputs.get(t('welcome.agentDirectory'))!.onChange!({ target: { value: '/user-edited' } } as never);

    render(true);
    expect(state.inputs.get(t('welcome.agentDirectory'))!.value).toBe('/user-edited');
    state.inputs.get(t('welcome.agentDirectory'))!.onChange!({ target: { value: '' } } as never);
    render(true);
    expect(state.inputs.get(t('welcome.agentDirectory'))!.value).toBe('');
  },
);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each(['opencode-v1', 'opencode-v2'] as const)('preserves the envelope for a canonical %s URL edit', async kind => {
  state.agents[0].kind = kind;
  state.keys = { [agentKeyOf('fixture')]: bindAgentPassword(state.agents[0], 'synthetic-password') };
  const envelope = state.keys[agentKeyOf('fixture')];
  render();
  edit(t('agent.v2Url'), ' http://fixture.invalid:4096/ ');
  await save();
  expect(kind === 'opencode-v1' ? probeV1Service : probeService).toHaveBeenCalledWith(
    expect.objectContaining({ password: 'synthetic-password' }),
  );
  expect(agentKeysStorage.set).not.toHaveBeenCalled();
  expect(state.keys[agentKeyOf('fixture')]).toBe(envelope);
  expect(resolveAgentPassword(state.keys, state.agents[0])).toBe('synthetic-password');
});

it.each([
  ['agent.v2Url', 'http://other.invalid:4096'],
  ['agent.serviceUsername', 'other-user'],
] as const)('retains an unmatched envelope without sending it after editing %s', async (label, value) => {
  const original = state.agents[0];
  const envelope = state.keys[agentKeyOf('fixture')];
  render();
  edit(t(label), value);
  await save();
  expect(probeV1Service).toHaveBeenCalledWith(expect.not.objectContaining({ password: expect.anything() }));
  expect(agentKeysStorage.set).not.toHaveBeenCalled();
  expect(state.keys[agentKeyOf('fixture')]).toBe(envelope);
  expect(resolveAgentPassword(state.keys, state.agents[0])).toBeUndefined();
  expect(resolveAgentPassword(state.keys, original)).toBe('synthetic-password');
});

it('reuses the saved credential when username edits return to the normalized original target', async () => {
  render();
  edit(t('agent.serviceUsername'), 'temporary-user');
  edit(t('agent.serviceUsername'), '');
  await save();
  expect(probeV1Service).toHaveBeenCalledWith(expect.objectContaining({ password: 'synthetic-password' }));
  expect(agentKeysStorage.set).not.toHaveBeenCalled();
});

it.each(['synthetic-replacement', ''])('persists deliberate password replacement or clearing (%s)', async password => {
  render();
  edit(t('agent.v2Password'), password);
  await save();
  expect(agentKeysStorage.set).toHaveBeenCalledOnce();
  expect(resolveAgentPassword(state.keys, state.agents[0])).toBe(password);
});

it('binds a newly entered password to the changed destination', async () => {
  render();
  edit(t('agent.v2Url'), 'http://other.invalid:4096');
  edit(t('agent.v2Password'), 'synthetic-new-target');
  await save();
  expect(probeV1Service).toHaveBeenCalledWith(expect.objectContaining({ password: 'synthetic-new-target' }));
  expect(resolveAgentPassword(state.keys, state.agents[0])).toBe('synthetic-new-target');
});

it('does not carry a password draft or saved password into a different target connection test', async () => {
  render();
  edit(t('agent.v2Password'), 'synthetic-draft');
  edit(t('agent.v2Url'), 'http://other.invalid:4096');
  expect(state.inputs.get(t('agent.v2Password'))!.value).toBe('');
  state.buttons.get(t('agent.v2Test'))!.onClick!({} as never);
  await vi.waitFor(() => expect(probeV1Service).toHaveBeenCalled());
  expect(probeV1Service).toHaveBeenCalledWith(expect.not.objectContaining({ password: expect.anything() }));
});

it.each(['opencode-v1', 'opencode-v2'] as const)('%s settings exposes credential controls without default credentials', async kind => {

  state.agents = [];
  state.keys = {};
  render();
  state.slots[state.slots.indexOf('opencode-v2')] = kind;
  render();
  state.buttons.get(t('agent.add'))!.onClick!({} as never);
  const html = render();
  expect(state.inputs.has(t('agent.v2Password'))).toBe(true);
  expect(state.inputs.has(t('agent.serviceUsername'))).toBe(kind === 'opencode-v1');
  expect(html.includes(t('models.showKey'))).toBe(true);
  await save();
  expect(agentKeysStorage.set).not.toHaveBeenCalled();
  expect(kind === 'opencode-v1' ? probeV1Service : probeService).toHaveBeenCalledWith(
    expect.not.objectContaining({ password: expect.anything() }),
  );
});

it.each(['opencode-v1', 'opencode-v2'] as const)('%s welcome exposes credential controls without default credentials', async kind => {

  state.agents = [];
  state.keys = {};
  let html = render(true);
  expect(state.inputs.has(t('agent.v2Password'))).toBe(true);
  expect(html.includes(t('models.showKey'))).toBe(true);
  const kindSlot = state.slots.indexOf('opencode-v2');
  expect(kindSlot).toBeGreaterThanOrEqual(0);
  state.slots[kindSlot] = kind;
  html = render(true);
  expect(state.inputs.has(t('agent.serviceUsername'))).toBe(kind === 'opencode-v1');
  expect(state.inputs.has(t('agent.v2Password'))).toBe(true);

  state.inputs.get(t('welcome.agentDirectory'))!.onChange!({ target: { value: '/synthetic-project' } } as never);
  render(true);
  state.buttons.get(t('welcome.useThisAgent'))!.onClick!({} as never);
  await vi.waitFor(() => expect(agentsStorage.set).toHaveBeenCalled());
  expect(kind === 'opencode-v1' ? probeV1Service : probeService).toHaveBeenCalledWith(
    expect.not.objectContaining({ password: expect.anything() }),
  );
  expect(resolveAgentPassword(state.keys, state.agents[0])).toBe('');
});
