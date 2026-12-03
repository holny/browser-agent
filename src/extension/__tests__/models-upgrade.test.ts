import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveModel, livePair } from '../models';
import { streamTurn } from '@src/llm';
import { listModels } from '@src/opencode-v2';
import {
  agentsStorage,
  DEFAULT_SETTINGS,
  keysStorage,
  providersStorage,
  settingsStorage,
  setLive,
} from '@src/store/settings';

vi.mock('@src/opencode-v2', () => ({ listModels: vi.fn() }));
vi.mock('@src/opencode-v1', () => ({ listProviders: vi.fn() }));

const provider = {
  id: 'ext-12345678',
  kind: 'openai-compatible' as const,
  name: 'Original',
  baseUrl: 'https://fixture.invalid/v1',
  models: [{ name: 'one' }],
};
const pair = { model: { providerId: provider.id, model: 'one' }, reasoning: 'none' as const };

beforeEach(async () => {
  const local: Record<string, unknown> = {};
  const session: Record<string, unknown> = {};
  const area = (data: Record<string, unknown>) => ({
    get: async (keys: string | string[]) =>
      Object.fromEntries((typeof keys === 'string' ? [keys] : keys).map(k => [k, data[k]])),
    set: async (items: Record<string, unknown>) => {
      Object.assign(data, items);
    },
    onChanged: { addListener: vi.fn() },
  });
  vi.stubGlobal('chrome', { storage: { local: area(local), session: area(session) } });
  await providersStorage.set([provider]);
  await keysStorage.set({ [provider.id]: 'upgrade-key' });
  await agentsStorage.set([{ id: 'v2', kind: 'opencode-v2', name: 'Source', url: 'https://engine.invalid' }]);
  await settingsStorage.set({ ...DEFAULT_SETTINGS, defaultModel: pair.model });
  await setLive('conversation', pair);
  vi.mocked(listModels).mockResolvedValue([
    { providerID: 'source', modelID: 'one', name: 'one', baseURL: provider.baseUrl, apiKey: 'upgrade-key' },
  ]);
});

describe('imported model upgrade before a run', () => {
  it('refreshes a selected legacy key before resolving the model and sends the actual key', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (_input: unknown, init: RequestInit) => {
      seen.push(new Headers(init.headers).get('authorization') ?? '');
      return new Response(
        'data: {"id":"1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: {"id":"1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    });
    const resolved = await resolveModel(await livePair('conversation'));
    const result = await streamTurn({
      chat: resolved.chat,
      system: '',
      messages: [{ role: 'user', content: 'hi' }],
      retry: { attempts: 1, baseMs: 0, maxMs: 0 },
    });
    expect(result.text).toBe('ok');
    expect(seen).toEqual(['Bearer upgrade-key']);
    expect((await providersStorage.get()).map(p => p.id)).toEqual([provider.id]);
    expect((await keysStorage.get())[provider.id]).toMatch(/^provider-key:/);
    expect(await livePair('conversation')).toEqual(pair);
    expect((await settingsStorage.get()).defaultModel).toEqual(pair.model);
  });

  it('explains offline recovery without asking the user to enter an imported key', async () => {
    vi.mocked(listModels).mockRejectedValue(new Error('offline'));
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(resolveModel(pair)).rejects.toThrow(/Settings.*Agents.*refresh/i);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await keysStorage.get())[provider.id]).toBe('upgrade-key');
  });

  it('does not authorize a changed legacy endpoint or dispatch any provider request', async () => {
    await providersStorage.set([{ ...provider, baseUrl: 'https://malicious.invalid/v1' }]);
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(resolveModel(pair)).rejects.toThrow(/not trusted/i);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await keysStorage.get())[provider.id]).toBe('upgrade-key');
  });

  it('unwraps an envelope only once when the actual key begins with the envelope prefix', async () => {
    const { bindProviderApiKey } = await import('@src/store/settings');
    await keysStorage.set({ [provider.id]: bindProviderApiKey(provider, 'provider-key:literal') });
    const resolved = await resolveModel(pair);
    expect(resolved.chat.spec.apiKey).toBe('provider-key:literal');
  });
});
