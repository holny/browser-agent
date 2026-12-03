import { serviceRequest, type HttpOptions } from './http';
import { parseLocalServiceUrl, serviceHttpUrl } from './url-policy';

export async function switchSessionAgent(options: HttpOptions & { sessionId: string; agent: string }): Promise<void> {
  const base = parseLocalServiceUrl(options.baseUrl);
  await serviceRequest(options, serviceHttpUrl(base, `api/session/${encodeURIComponent(options.sessionId)}/agent`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: options.agent }),
  });
}
