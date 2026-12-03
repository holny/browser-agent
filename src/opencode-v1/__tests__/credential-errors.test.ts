import { expect, it, vi } from 'vitest';
import { createSession, readMessageUpdated, readSessionError } from '../index';

it('does not expose remote V1 error names bodies or messages', () => {
  const secret = 'fixture-password%252Fkey';
  const error = { name: secret, data: { message: secret, responseBody: secret, statusCode: 401 } };
  const session = readSessionError({ sessionID: 's', error });
  expect(JSON.stringify(session)).not.toContain(secret);
  expect(session?.detail).toBe('HTTP 401');
  const message = readMessageUpdated({ sessionID: 's', info: { id: 'm', sessionID: 's', role: 'assistant', error } });
  expect(message?.error).toBeDefined();
  expect(JSON.stringify(message)).not.toContain(secret);
});

it('does not expose malformed successful JSON responses in V1 errors', async () => {
  vi.stubGlobal('fetch', async () => new Response('fixture-password-not-json'));
  try {
    await expect(createSession({ baseUrl: 'http://localhost', directory: '/tmp' })).rejects.toThrow(
      'V1 service returned invalid JSON',
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
