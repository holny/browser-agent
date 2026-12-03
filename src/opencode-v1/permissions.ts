import { v1Fetch, v1Headers, v1Json } from './auth';
import type { V1Credentials } from './auth';

export async function listPermissions(
  options: V1Credentials & {
    baseUrl: string;
    directory: string;
    signal?: AbortSignal;
  },
): Promise<Record<string, unknown>[]> {
  const url = new URL(`${options.baseUrl.replace(/\/+$/, '')}/permission`);
  url.searchParams.set('directory', options.directory);
  const response = await v1Fetch(url, {
    headers: v1Headers(options),
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`V1 pending permissions: HTTP ${response.status}`);
  const data: unknown = await v1Json(response);
  if (!Array.isArray(data)) throw new Error('V1 pending permissions response is not an array');
  return data.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object');
}
