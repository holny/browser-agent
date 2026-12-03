// V2 引擎的 agent 清单（GET /api/agent）：「Agent 类型」下拉的选项来源。
import type { HttpOptions } from './http';
import { parseLocalServiceUrl, serviceHttpUrl } from './url-policy';
import { serviceRequest } from './http';

export interface EngineAgent {
  name: string;
  id?: string;
  description?: string;
  mode?: string;
}

export async function listAgents(options: HttpOptions & { directory?: string }): Promise<EngineAgent[]> {
  const base = parseLocalServiceUrl(options.baseUrl);
  const response = await serviceRequest(options, serviceHttpUrl(base, 'api/agent'), {
    method: 'GET',
    headers: {
      ...(options.directory ? { 'x-opencode-directory': encodeURIComponent(options.directory) } : {}),
    },
  });
  if (!response.ok) throw new Error(`agent list answered ${response.status}`);
  const data = (await response.json().catch(() => ({}))) as { data?: Array<Record<string, unknown>> };
  return (data.data ?? [])
    .filter(
      (a): a is Record<string, unknown> & { name: string } =>
        typeof a === 'object' && a !== null && typeof a.name === 'string',
    )
    .map(a => ({
      name: a.name,
      ...(typeof a.id === 'string' ? { id: a.id } : {}),
      ...(typeof a.description === 'string' ? { description: a.description } : {}),
      ...(typeof a.mode === 'string' ? { mode: a.mode } : {}),
    }));
}
