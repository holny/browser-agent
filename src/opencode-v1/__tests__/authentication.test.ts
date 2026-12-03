import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  abortSession,
  checkService,
  createSession,
  listAgents,
  listPermissions,
  listProviders,
  postHeartbeat,
  probeLiveness,
  probeV1Service,
  promptAsync,
  replyPermission,
  subscribeEvents,
} from '../index';

const username = '用户';
const password = ' 密码:🔐 ';
const expected = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
let server: Server;
let baseUrl: string;
const paths: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/open-redirect/global/health') {
      res.writeHead(302, { location: '/open/global/health' }).end();
      return;
    }
    if (req.url === '/open/global/health' && !req.headers.authorization) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ healthy: true }));
      return;
    }
    if (
      req.url === '/default/global/health' &&
      req.headers.authorization === `Basic ${Buffer.from(`opencode:${password}`, 'utf8').toString('base64')}`
    ) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ healthy: true }));
      return;
    }
    if (req.headers.authorization !== expected) {
      res.writeHead(401).end();
      return;
    }
    if (req.url === '/redirect/global/health') {
      res.writeHead(302, { location: '/global/health' }).end();
      return;
    }
    const url = new URL(req.url!, 'http://localhost');
    paths.push(url.pathname);
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/heartbeat') return void res.writeHead(404).end();
    if (url.pathname === '/global/health') return void res.end(JSON.stringify({ healthy: true, version: 'fixture' }));
    if (url.pathname === '/path') return void res.end(JSON.stringify({ directory: '/work space', worktree: '/work' }));
    if (url.pathname === '/provider') return void res.end(JSON.stringify({ all: [] }));
    if (url.pathname === '/agent' || url.pathname === '/permission') return void res.end('[]');
    if (url.pathname === '/session') return void res.end(JSON.stringify({ id: 'ses_auth' }));
    if (url.pathname === '/event') {
      res.setHeader('content-type', 'text/event-stream');
      return void res.end('data: {"type":"server.connected","properties":{}}\n\n');
    }
    res.writeHead(204).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(() => new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve()))));

describe('V1 authenticated HTTP and SSE', () => {
  it('rejects credential-bearing URLs without exposing their contents', async () => {
    const url = new URL(baseUrl);
    url.username = 'fixture-user';
    url.password = 'fixture-url-password';
    const error = await checkService({ baseUrl: url.toString() }).catch((error: Error) => error);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain('fixture-user');
    expect(String(error)).not.toContain('fixture-url-password');
  });

  it('does not follow redirects while carrying service credentials', async () => {
    await expect(checkService({ baseUrl: `${baseUrl}/redirect`, username, password })).rejects.toThrow();
  });
  it('leaves unprotected services usable without Authorization', async () => {
    await expect(checkService({ baseUrl: `${baseUrl}/open` })).resolves.toEqual({});
    await expect(checkService({ baseUrl: `${baseUrl}/open-redirect` })).rejects.toThrow('V1 service request failed');
  });

  it('uses the native default username when none is configured', async () => {
    await expect(checkService({ baseUrl: `${baseUrl}/default`, password })).resolves.toEqual({});
  });
  it('authenticates every route with UTF8 credentials without changing paths', async () => {
    const options = { baseUrl, username, password, directory: '/work space' };
    await expect(checkService(options)).resolves.toEqual({ version: 'fixture' });
    await expect(probeLiveness(options)).resolves.toEqual({ version: 'fixture' });
    await expect(postHeartbeat(options)).resolves.toBe(false);
    await expect(probeV1Service(options)).resolves.toMatchObject({ directory: '/work space' });
    await expect(listProviders(options)).resolves.toEqual([]);
    await expect(listAgents(options)).resolves.toEqual([]);
    await expect(createSession(options)).resolves.toEqual({ id: 'ses_auth' });
    await promptAsync({ ...options, sessionId: 'ses_auth', text: 'hello' });
    await abortSession({ ...options, sessionId: 'ses_auth' });
    await listPermissions(options);
    await replyPermission({ ...options, requestID: 'per/one', reply: 'once' });
    const events: string[] = [];
    const stream = await subscribeEvents({
      ...options,
      signal: new AbortController().signal,
      onEvent: event => events.push(event.type),
    });
    await expect.poll(() => events).toContain('server.connected');
    stream.close();
    expect(new Set(paths)).toEqual(
      new Set([
        '/global/health',
        '/heartbeat',
        '/path',
        '/provider',
        '/agent',
        '/session',
        '/session/ses_auth/prompt_async',
        '/session/ses_auth/abort',
        '/permission',
        '/permission/per%2Fone/reply',
        '/event',
      ]),
    );
  });

  it.each([undefined, 'wrong'])('rejects missing or incorrect passwords (%s)', async wrong => {
    await expect(checkService({ baseUrl, username, password: wrong })).rejects.toMatchObject({ status: 401 });
    await expect(probeLiveness({ baseUrl, username, password: wrong })).rejects.toMatchObject({ status: 401 });
  });
});
