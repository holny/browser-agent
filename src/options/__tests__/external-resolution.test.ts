import { describe, expect, it } from 'vitest';
import { externalResolution } from '../external-resolution';

describe('externalResolution', () => {
  it('counts models already present on a repeat import', () => {
    expect(externalResolution({ providers: 0, models: 0, modelNames: ['one'] })).toEqual({ status: 'ok', count: 1 });
  });

  it('distinguishes an empty import from a failed request', () => {
    expect(externalResolution({ providers: 0, models: 0, modelNames: [] })).toEqual({ status: 'empty', count: 0 });
    expect(externalResolution(null)).toEqual({ status: 'error', count: 0 });
  });
});
