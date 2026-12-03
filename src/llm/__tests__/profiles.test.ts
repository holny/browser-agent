import { describe, expect, it } from 'vitest';
import { requestOutputLimit, resolveProfile } from '../profiles';

describe('model profiles', () => {
  it('reads the catalogue, also behind a vendor prefix', () => {
    expect(resolveProfile({ kind: 'anthropic', modelName: 'claude-sonnet-5-5' }).contextWindow).toBe(1_000_000);
    expect(resolveProfile({ kind: 'openrouter', modelName: 'anthropic/claude-sonnet-5-5' }).vision).toBe(true);
    expect(resolveProfile({ kind: 'ollama', modelName: 'qwen3:8b' }).contextWindow).toBe(32_768);
  });

  it('falls back to a cautious default', () => {
    expect(resolveProfile({ kind: 'ollama', modelName: 'mystery' }).contextWindow).toBe(16_384);
    expect(resolveProfile({ kind: 'openai', modelName: 'mystery' }).contextWindow).toBe(128_000);
  });

  it('applies the user overrides, and detection only lowers the window', () => {
    const base = { kind: 'ollama' as const, modelName: 'qwen3:8b' };
    expect(resolveProfile({ ...base, overrides: { contextWindow: 65_536, vision: true } })).toMatchObject({
      contextWindow: 65_536,
      vision: true,
    });
    expect(resolveProfile({ ...base, overrides: { contextWindow: 65_536 }, detectedContext: 8192 }).contextWindow).toBe(
      8192,
    );
    expect(resolveProfile({ ...base, overrides: { contextWindow: 4096 }, detectedContext: 8192 }).contextWindow).toBe(
      4096,
    );
  });

  it('caps the output limit of a request to a quarter of the window', () => {
    expect(
      requestOutputLimit(resolveProfile({ kind: 'ollama', modelName: 'x', overrides: { contextWindow: 8192 } })),
    ).toBe(2048);
    expect(requestOutputLimit(resolveProfile({ kind: 'anthropic', modelName: 'claude-sonnet-5-5' }))).toBe(16_384);
  });

  it('efforts declared by the entry become always with identity wire when the catalogue has no row', () => {
    const profile = resolveProfile({
      kind: 'openai-compatible',
      modelName: 'unknown-model',
      efforts: ['low', 'medium', 'high'],
    });
    expect(profile.reasoning).toBe('always');
    expect(profile.wire).toEqual({ low: 'low', medium: 'medium', high: 'high' });
  });

  it('efforts do not override a probe conclusion that the model does not reason', () => {
    const profile = resolveProfile({
      kind: 'openai-compatible',
      modelName: 'unknown-model',
      efforts: ['low', 'medium', 'high'],
      tested: { reasons: false, at: '2026-11-30T00:00:00Z' },
    });
    expect(profile.reasoning).toBe('none');
    expect(profile.wire).toBeUndefined();
  });
});
