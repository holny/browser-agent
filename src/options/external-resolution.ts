import type { LoadedExternal } from '@src/store/external-providers';

export function externalResolution(result: LoadedExternal | null): { status: 'ok' | 'empty' | 'error'; count: number } {
  if (!result) return { status: 'error', count: 0 };
  const count = result.modelNames.length;
  return { status: count ? 'ok' : 'empty', count };
}
