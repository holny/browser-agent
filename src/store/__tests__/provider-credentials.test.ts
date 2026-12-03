import { describe, expect, it } from 'vitest';
import {
  bindProviderApiKey,
  providerCredentialTarget,
  resolveProviderApiKey,
  selectableModels,
  type ProviderConfig,
} from '../settings';

const provider: ProviderConfig = {
  id: 'ext-1234abcd',
  kind: 'openai-compatible',
  name: 'Fixture',
  baseUrl: 'https://fixture.invalid/Api/v1',
  models: [],
};

describe('imported provider credentials', () => {
  it('deduplicates equivalent bound and manual keys without changing the selected provider reference', () => {
    const imported = { ...provider, models: [{ name: 'm' }] };
    const manual = { ...imported, id: 'manual' };
    const keys = { [imported.id]: bindProviderApiKey(imported, 'synthetic-key'), manual: 'synthetic-key' };
    const selected = selectableModels([imported, manual], keys, { providerId: manual.id, model: 'm' });
    expect(selected).toHaveLength(1);
    expect(selected[0].provider.id).toBe(manual.id);
    expect(resolveProviderApiKey(keys, selected[0].provider)).toBe('synthetic-key');
    const changed = { ...imported, baseUrl: 'https://other.invalid' };
    expect(selectableModels([changed, manual], keys)).toHaveLength(2);
  });
  it('resolves only the endpoint the imported credential was bound to', () => {
    const keys = { [provider.id]: bindProviderApiKey(provider, 'synthetic-provider-key') };
    expect(resolveProviderApiKey(keys, provider)).toBe('synthetic-provider-key');
    for (const baseUrl of [
      'https://other.invalid/Api/v1',
      'http://fixture.invalid/Api/v1',
      'https://fixture.invalid/api/v1',
      'https://fixture.invalid/Api/v2',
      'https://fixture.invalid/Api/v1/',
      'https://fixture.invalid/Api/v1?destination=other',
      'https://user:synthetic-password@fixture.invalid/Api/v1',
    ]) {
      expect(() => resolveProviderApiKey(keys, { ...provider, baseUrl })).toThrow(/Settings.*Agents.*refresh/i);
    }
    expect(() => resolveProviderApiKey(keys, { ...provider, kind: 'openai' })).toThrow(/not trusted/i);
  });

  it('normalizes only URL origin casing and preserves path casing', () => {
    expect(providerCredentialTarget({ ...provider, baseUrl: 'HTTPS://FIXTURE.INVALID:443/Api/v1' })).toBe(
      providerCredentialTarget(provider),
    );
    expect(providerCredentialTarget({ ...provider, baseUrl: 'https://fixture.invalid/api/v1' })).not.toBe(
      providerCredentialTarget(provider),
    );
  });

  it.each([
    'https://fixture.invalid/v1?token=synthetic-query',
    'https://fixture.invalid/v1#fragment',
    'https://user:synthetic-password@fixture.invalid/v1',
    'file:///tmp/fixture',
    'not-a-url',
  ])('refuses ambiguous imported endpoint %s without reflecting it in the error', baseUrl => {
    expect(() => bindProviderApiKey({ ...provider, baseUrl }, 'synthetic-provider-key')).toThrow(
      'Invalid imported provider endpoint. Use an HTTP(S) API address without userinfo, query or fragment.',
    );
  });

  it('fails closed for legacy imported plaintext without silently rebinding it', () => {
    const keys = { [provider.id]: 'synthetic-legacy-key' };
    expect(() => resolveProviderApiKey(keys, provider)).toThrow(/not trusted/i);
    expect(() => resolveProviderApiKey(keys, { ...provider, baseUrl: 'https://other.invalid' })).toThrow(
      /not trusted/i,
    );
    expect(keys[provider.id]).toBe('synthetic-legacy-key');
  });

  it('preserves manually configured providers and empty optional keys', () => {
    const manual = { ...provider, id: 'manual-provider' };
    expect(resolveProviderApiKey({ [manual.id]: 'synthetic-manual-key' }, manual)).toBe('synthetic-manual-key');
    expect(resolveProviderApiKey({}, manual)).toBeUndefined();
    expect(resolveProviderApiKey({}, provider)).toBeUndefined();
  });

  it('does not fall back to plaintext after a malformed envelope or provider id change', () => {
    const bound = bindProviderApiKey(provider, 'synthetic-provider-key');
    expect(() => resolveProviderApiKey({ [provider.id]: bound.slice(0, -3) }, provider)).toThrow(/not trusted/i);
    expect(() =>
      resolveProviderApiKey({ alias: bound }, { ...provider, id: 'alias', baseUrl: 'https://other.invalid' }),
    ).toThrow(/not trusted/i);
  });
});
