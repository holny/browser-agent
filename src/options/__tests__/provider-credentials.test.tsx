import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ProvidersSection } from '../ProvidersSection';
import { bindProviderApiKey, keysStorage, providersStorage, type ProviderConfig } from '@src/store/settings';

const state = vi.hoisted(() => ({ provider: null as ProviderConfig | null, keys: {} as Record<string, string> }));
vi.mock('@src/ui/hooks', () => ({
  useStorage: (storage: unknown, fallback: unknown) => {
    if (storage === providersStorage) return state.provider ? [state.provider] : [];
    if (storage === keysStorage) return state.keys;
    return fallback;
  },
}));

describe('provider credential warning', () => {
  it('shows an actionable warning for edited imported endpoints without exposing the saved credential', () => {
    const original: ProviderConfig = {
      id: 'ext-1234abcd',
      kind: 'openai-compatible',
      name: 'Fixture',
      baseUrl: 'https://fixture.invalid/v1',
      models: [{ name: 'fixture-model' }],
    };
    state.keys = { [original.id]: bindProviderApiKey(original, 'synthetic-do-not-render') };
    state.provider = { ...original, baseUrl: 'https://other.invalid/v1' };
    const html = renderToStaticMarkup(<ProvidersSection />);
    expect(html).toContain('not trusted for this endpoint');
    expect(html).toContain('reconnect the original V1/V2 service');
    expect(html).not.toContain('synthetic-do-not-render');
    state.provider = original;
    expect(renderToStaticMarkup(<ProvidersSection />)).not.toContain('not trusted for this endpoint');
  });
});
