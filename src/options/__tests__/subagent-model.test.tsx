import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as React from 'react';
import type { AgentConfig, Settings } from '@src/store/settings';
import { agentKeyOf, bindAgentPassword, DEFAULT_SETTINGS, settingsStorage } from '@src/store/settings';
import { listProviders } from '@src/opencode-v1';
import { listModels } from '@src/opencode-v2';
import { SubagentModelSelect } from '../SubagentModelSelect';
import { t } from '@src/ui/i18n';

const state = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<() => void>,
  cleanups: [] as Array<() => void>,
  keys: {} as Record<string, string>,
  select: undefined as React.ComponentProps<'select'> | undefined,
}));

vi.mock('react', async importOriginal => ({
  ...(await importOriginal<typeof React>()),
  useState: (initial: unknown) => {
    const index = state.cursor++;
    if (!(index in state.slots)) state.slots[index] = initial;
    return [
      state.slots[index],
      (value: unknown) => {
        state.slots[index] = typeof value === 'function' ? value(state.slots[index]) : value;
      },
    ];
  },
  useEffect: (effect: () => void | (() => void), dependencies: unknown[]) => {
    const index = state.cursor++;
    const previous = state.slots[index] as unknown[] | undefined;
    if (!previous || dependencies.some((value, i) => value !== previous[i])) {
      state.slots[index] = dependencies;
      state.effects.push(() => {
        state.cleanups[index]?.();
        state.cleanups[index] = effect() ?? (() => undefined);
      });
    }
  },
}));
vi.mock('@src/ui/hooks', () => ({ useStorage: () => state.keys }));
vi.mock('@src/ui/components', () => ({
  Select: (props: React.ComponentProps<'select'>) => {
    state.select = props;
    return <select {...props} />;
  },
}));
vi.mock('@src/opencode-v1', () => ({ listProviders: vi.fn() }));
vi.mock('@src/opencode-v2', () => ({ listModels: vi.fn() }));

const first: AgentConfig = {
  id: 'first',
  kind: 'opencode-v1',
  name: 'First',
  url: 'http://localhost:4096',
  username: 'user',
};
const second: AgentConfig = { id: 'second', kind: 'opencode-v2', name: 'Second', url: 'http://localhost:4096' };
let settings: Settings;

function render(agent = first, directory = '/shared') {
  state.cursor = 0;
  const markup = renderToStaticMarkup(<SubagentModelSelect agent={agent} directory={directory} settings={settings} />);
  state.effects.splice(0).forEach(effect => effect());
  return markup;
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function choose(value: string) {
  state.select!.onChange!({ target: { value } } as never);
}

beforeEach(() => {
  state.slots = [];
  state.cursor = 0;
  state.effects = [];
  state.cleanups = [];
  state.keys = { [agentKeyOf(first.id)]: bindAgentPassword(first, 'service-secret') };
  settings = { ...DEFAULT_SETTINGS };
  vi.mocked(listProviders).mockResolvedValue([
    {
      id: 'connected',
      name: 'Connected Provider',
      hasKey: false,
      connected: true,
      apiKey: 'private-key',
      baseURL: 'https://private.invalid',
      models: [{ id: 'model', name: 'Model Name' }],
    },
    {
      id: 'offline',
      name: 'Offline',
      hasKey: true,
      connected: false,
      models: [{ id: 'offline-model', name: 'Offline Model' }],
    },
    { id: 'legacy', name: 'Legacy', hasKey: false, models: [{ id: 'legacy-model', name: 'Legacy Model' }] },
  ]);
  vi.mocked(listModels).mockResolvedValue([{ providerID: 'v2-provider', modelID: 'v2-model', name: 'V2 Model' }]);
  vi.spyOn(settingsStorage, 'set').mockImplementation(async update => {
    settings = typeof update === 'function' ? await update(settings) : update;
  });
});

afterEach(() => {
  state.cleanups.forEach(cleanup => cleanup?.());
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('lists connected and legacy V1 models through service auth and the shared directory without rendering secrets', async () => {
  render();
  await settle();
  const markup = render();
  expect(listProviders).toHaveBeenCalledWith(
    expect.objectContaining({
      baseUrl: first.url,
      username: 'user',
      password: 'service-secret',
      directory: '/shared',
      signal: expect.any(AbortSignal),
    }),
  );
  expect(markup).toContain('Model Name · Connected Provider');
  expect(markup).toContain('Legacy Model · Legacy');
  expect(markup).not.toMatch(/Offline Model|private-key|private.invalid|service-secret/);
  expect(state.select!.value).toBe('');
  expect(settingsStorage.set).not.toHaveBeenCalled();
});

it('persists independent model/provider pairs and lets legacy users retain the service default', async () => {
  render();
  await settle();
  render();
  choose(JSON.stringify(['connected', 'model']));
  await settle();
  expect(settings.subagentModels).toEqual({ first: { providerID: 'connected', modelID: 'model' } });
  render(second);
  await settle();
  expect(render(second)).toContain('V2 Model · v2-provider');
  choose(JSON.stringify(['v2-provider', 'v2-model']));
  await settle();
  expect(settings.subagentModels).toEqual({
    first: { providerID: 'connected', modelID: 'model' },
    second: { providerID: 'v2-provider', modelID: 'v2-model' },
  });
  expect(listModels).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: second.url, directory: '/shared' }));
  choose('');
  await settle();
  expect(settings.subagentModels).toEqual({ first: { providerID: 'connected', modelID: 'model' } });
});

it('ignores late results from the previously selected agent and blocks stale selection handlers', async () => {
  let resolve!: (value: Awaited<ReturnType<typeof listProviders>>) => void;
  vi.mocked(listProviders).mockReturnValueOnce(
    new Promise(done => {
      resolve = done;
    }),
  );
  render();
  render(second);
  await settle();
  expect(render(second)).toContain('V2 Model');
  resolve([{ id: 'stale', name: 'Stale Provider', hasKey: true, models: [{ id: 'stale', name: 'Stale Model' }] }]);
  await settle();
  expect(render(second)).not.toContain('Stale Model');
  choose(JSON.stringify(['stale', 'stale']));
  expect(settingsStorage.set).not.toHaveBeenCalled();
});

it('refreshes when the shared directory changes and does not replace an unavailable saved model', async () => {
  settings.subagentModels = { first: { providerID: 'gone', modelID: 'gone' } };
  render();
  await settle();
  render();
  expect(state.select!.value).toBe(JSON.stringify(['gone', 'gone']));
  expect(settingsStorage.set).not.toHaveBeenCalled();
  render(first, '/changed');
  await settle();
  render(first, '/changed');
  expect(listProviders).toHaveBeenLastCalledWith(expect.objectContaining({ directory: '/changed' }));
});

it('rejects a previous agent selection handler after switching agents', async () => {
  render();
  await settle();
  render();
  const previous = state.select!.onChange!;
  render(second);
  await settle();
  render(second);
  previous({ target: { value: JSON.stringify(['connected', 'model']) } } as never);
  expect(settingsStorage.set).not.toHaveBeenCalled();
});

it('uses the V2 provider display name when supplied instead of its identifier', async () => {
  vi.mocked(listModels).mockResolvedValueOnce([
    {
      providerID: 'provider-id',
      modelID: 'model-id',
      name: 'V2 Model',
      providerName: 'Provider Display Name',
    },
  ]);
  render(second);
  await settle();
  expect(render(second)).toContain('V2 Model · Provider Display Name');
});

it('shows a safe error without exposing raw service failures or discarding the saved model', async () => {
  vi.mocked(listProviders).mockRejectedValueOnce(new Error('private-key https://private.invalid'));
  render();
  await settle();
  const markup = render();
  expect(markup).toContain(t('settings.task.modelLoadFailed'));
  expect(markup).not.toMatch(/private-key|private.invalid/);
  expect(settingsStorage.set).not.toHaveBeenCalled();
});
