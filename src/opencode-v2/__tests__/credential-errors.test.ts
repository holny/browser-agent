import { afterEach, expect, it, vi } from 'vitest';
import { checkService, probeLiveness } from '../../opencode-v1';
import { connectService, serviceRequest, parseResponseBody } from '../http';
import { z } from 'zod';
import { parseLocalServiceUrl } from '../url-policy';

afterEach(() => vi.unstubAllGlobals());

it('blocks redirects and does not echo rejected schema input', async () => {
  let redirect: RequestRedirect | undefined;
  await serviceRequest(
    {
      baseUrl: 'http://localhost:4096',
      password: 'fixture-password',
      fetchImpl: async (_url, init) => {
        redirect = init?.redirect;
        return Response.json({});
      },
    },
    new URL('http://localhost:4096/api/info'),
  );
  expect(redirect).toBe('error');
  await expect(
    parseResponseBody(
      Response.json({ secret: 'fixture-password' }),
      z.object({ secret: z.literal('safe') }),
      'server info',
    ),
  ).rejects.not.toThrow('fixture-password');
});

it('does not expose rejected URL credentials or query values in errors', () => {
  const secret = 'fixture-sensitive-value';
  for (const candidate of [`http://user:${secret}@localhost`, `http://localhost/?token=${secret}`]) {
    try {
      parseLocalServiceUrl(candidate);
      throw new Error('Expected URL rejection');
    } catch (error) {
      expect(String(error).includes(secret)).toBe(false);
    }
  }
});

it('does not propagate credentials from network errors in health checks', async () => {
  const secret = 'fixture-sensitive-value';
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(secret)));
  for (const probe of [probeLiveness, checkService, connectService]) {
    try {
      await probe({ baseUrl: 'http://localhost:4096', password: secret });
      throw new Error('Expected network failure');
    } catch (error) {
      expect(String(error).includes(secret)).toBe(false);
    }
  }
});
