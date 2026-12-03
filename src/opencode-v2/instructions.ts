import { LocalServiceUrlError, parseLocalServiceUrl, serviceHttpUrl } from './url-policy';
import { serviceRequest, TransportError, type HttpOptions } from './http';

export async function putSessionInstructions(
  options: HttpOptions & {
    sessionId: string;
    key: string;
    value: string;
    directory?: string;
    signal?: AbortSignal;
  },
): Promise<void> {
  try {
    const base = parseLocalServiceUrl(options.baseUrl);
    const path = `api/experimental/session/${encodeURIComponent(options.sessionId)}/instructions/entries/${encodeURIComponent(options.key)}`;
    const fetchImpl = options.fetchImpl ?? fetch;
    const signal = options.signal;
    const response = await serviceRequest(
      {
        ...options,
        fetchImpl: (url, init) =>
          fetchImpl(url, {
            ...init,
            signal: signal ? AbortSignal.any(init?.signal ? [signal, init.signal] : [signal]) : init?.signal,
          }),
      },
      serviceHttpUrl(base, path),
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          ...(options.directory !== undefined ? { 'x-opencode-directory': encodeURIComponent(options.directory) } : {}),
        },
        body: JSON.stringify({ value: options.value }),
      },
    );
    if (response.status !== 204)
      throw new TransportError(
        'invalid-response',
        `the opencode server answered ${response.status} instead of 204 for the session instructions entry`,
        response.status,
      );
  } catch (error) {
    if (error instanceof LocalServiceUrlError) throw new TransportError('invalid-url', error.message);
    throw error;
  }
}
