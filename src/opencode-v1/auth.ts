export interface V1Credentials {
  username?: string;
  password?: string;
}

export async function v1Json(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error('V1 service returned invalid JSON');
  }
}

export function v1Headers(credentials: V1Credentials, initial?: HeadersInit): Headers {
  const headers = new Headers(initial);
  if (credentials.password) {
    const bytes = new TextEncoder().encode(`${credentials.username || 'opencode'}:${credentials.password}`);
    headers.set('authorization', `Basic ${btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))}`);
  }
  return headers;
}

export async function v1Fetch(url: string | URL, init?: RequestInit): Promise<Response> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new Error('Invalid V1 service address');
  }
  if (target.username || target.password) throw new Error('V1 service credentials must not be included in the address');
  try {
    return await fetch(url, {
      ...init,
      redirect: 'error',
    });
  } catch (error) {
    if (error instanceof DOMException && (error.name === 'AbortError' || error.name === 'TimeoutError'))
      throw new DOMException('V1 service request interrupted', error.name);
    throw new Error('V1 service request failed');
  }
}
