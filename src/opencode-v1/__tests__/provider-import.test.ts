import { afterEach, expect, it, vi } from 'vitest';
import { listProviders } from '../index';

afterEach(() => vi.unstubAllGlobals());

it('preserves V1 connected provider membership separately from the catalog', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        connected: ['fixture-provider'],
        all: [
          { id: 'fixture-provider', models: { one: {}, two: {} } },
          { id: 'catalog-only', models: { other: {} } },
        ],
      }),
    ),
  );
  const providers = await listProviders({ baseUrl: 'http://localhost:4096', directory: '' });
  expect(providers.map(p => [p.id, p.connected])).toEqual([
    ['fixture-provider', true],
    ['catalog-only', false],
  ]);
});

it('reads resolved V1 keys and per-model API endpoints without copying arbitrary headers', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        all: [
          {
            id: 'fixture-provider',
            key: 'synthetic-model-key',
            options: { litellmProxy: true },
            models: {
              public: {
                name: 'Public label',
                api: { id: 'wire-model', url: 'https://proxy.invalid/v1' },
                headers: { cookie: 'synthetic-private' },
              },
            },
          },
        ],
      }),
    ),
  );
  const [provider] = await listProviders({ baseUrl: 'http://localhost:4096', directory: '/fixture' });
  expect(provider.hasKey).toBe(true);
  expect(provider.apiKey).toBe('synthetic-model-key');
  expect(provider.models[0]).toMatchObject({ id: 'public', apiId: 'wire-model', baseURL: 'https://proxy.invalid/v1' });
  expect(JSON.stringify(provider)).not.toContain('synthetic-private');
});

it.each(['https://configured.invalid/v1', ''])(
  'matches V1 endpoint override precedence for %s without substituting the service URL',
  async baseURL => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          all: [
            {
              id: 'fixture-provider',
              key: 'synthetic-fallback-key',
              options: { apiKey: 'synthetic-override-key', baseURL },
              models: { one: { api: { id: 'wire', url: 'https://model.invalid/v1' } } },
            },
          ],
        }),
      ),
    );
    const [provider] = await listProviders({ baseUrl: 'http://localhost:4096', directory: '' });
    expect(provider.apiKey).toBe('synthetic-override-key');
    expect(provider.models[0].baseURL).toBe(baseURL || 'https://model.invalid/v1');
  },
);
