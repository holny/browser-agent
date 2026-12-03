import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createModel } from '../providers';
import { listModels, testConnection } from '../connection';
import { streamTurn } from '../stream';
import { readModelInfo } from '../model-info';

describe('provider credential safety', () => {
  it.each([
    ['openai', 'https://api.openai.com/v1'],
    ['anthropic', 'https://api.anthropic.com/v1'],
    ['gemini', 'https://generativelanguage.googleapis.com/v1beta'],
    ['openrouter', 'https://openrouter.ai/api/v1'],
    ['ollama', 'http://localhost:11434/v1'],
    ['lmstudio', 'http://localhost:1234/v1'],
  ] as const)('uses the %s default URL when resolving a bound credential', async (kind, baseUrl) => {
    const apiKey = `provider-key:${JSON.stringify({ version: 1, target: JSON.stringify([kind, baseUrl]), apiKey: 'default-key' })}`;
    const model = createModel({ kind, modelName: 'one', apiKey });
    expect(model.spec.apiKey).toBe('default-key');
    expect(() => createModel({ kind, modelName: 'one', baseUrl: `${baseUrl}/changed`, apiKey })).toThrow(
      /not trusted/i,
    );
  });

  it('preserves validated context capacity for recovery without reflecting the provider message', async () => {
    const result = await streamTurn({
      chat: createModel(
        { kind: 'openai-compatible', modelName: 'm', apiKey: 'fixture-key' },
        {
          fetch: async () =>
            Response.json({ error: { message: 'maximum context length is 8192 fixture-key' } }, { status: 400 }),
        },
      ),
      system: '',
      messages: [{ role: 'user', content: 'hi' }],
      retry: { attempts: 1, baseMs: 0, maxMs: 0 },
    });
    expect(result.error?.limit).toBe(8192);
    expect(result.error?.message).not.toContain('fixture-key');
  });
  it('does not expose malformed successful JSON responses in list errors', async () => {
    await expect(
      listModels(
        { kind: 'openai-compatible', baseUrl: 'http://localhost/v1', apiKey: 'fixture-password' },
        async () => new Response('fixture-password-not-json'),
      ),
    ).rejects.toThrow('The model provider returned invalid JSON');
  });
  it.each(['openai', 'anthropic', 'gemini', 'openai-compatible'] as const)(
    'decodes %s envelopes before its SDK receives the key',
    async kind => {
      const baseUrl = 'http://localhost/v1';
      const apiKey = `provider-key:${JSON.stringify({ version: 1, target: JSON.stringify([kind, baseUrl]), apiKey: 'synthetic-sdk-key' })}`;
      const headers: Headers[] = [];
      const fetcher: typeof fetch = async (_input, init) => {
        headers.push(new Headers(init?.headers));
        return Response.json({ error: { message: 'refused' } }, { status: 401 });
      };
      await streamTurn({
        chat: createModel({ kind, modelName: 'm', baseUrl, apiKey }, { fetch: fetcher }),
        system: '',
        messages: [{ role: 'user', content: 'hi' }],
        retry: { attempts: 1, baseMs: 0, maxMs: 0 },
      });
      expect(headers).toHaveLength(1);
      expect(
        headers[0].get(kind === 'anthropic' ? 'x-api-key' : kind === 'gemini' ? 'x-goog-api-key' : 'authorization'),
      ).toBe(kind === 'openai' || kind === 'openai-compatible' ? 'Bearer synthetic-sdk-key' : 'synthetic-sdk-key');
    },
  );

  it.each([
    { baseUrl: 'http://localhost/v1/' },
    { baseUrl: 'http://localhost/V1' },
    { baseUrl: 'https://localhost/v1' },
    { baseUrl: 'http://localhost/v1?key=value' },
    { baseUrl: 'http://user:password@localhost/v1' },
    { kind: 'openai' as const },
  ])('rejects mismatched spec %j without fetching model metadata or model lists', async changed => {
    const spec = {
      kind: 'openai-compatible' as const,
      baseUrl: 'http://localhost/v1',
      modelName: 'm',
      apiKey: `provider-key:${JSON.stringify({ version: 1, target: JSON.stringify(['openai-compatible', 'http://localhost/v1']), apiKey: 'synthetic-sdk-key' })}`,
    };
    let calls = 0;
    const fetcher: typeof fetch = async () => {
      calls++;
      return Response.json({});
    };
    await expect(listModels({ ...spec, ...changed }, fetcher)).rejects.toThrow(/not trusted/);
    await expect(readModelInfo({ ...spec, ...changed }, fetcher)).rejects.toThrow(/not trusted/);
    expect(calls).toBe(0);
  });

  it('resolves a bound key against the actual request target and rejects mismatches before dispatch', async () => {
    const provider = { kind: 'openai-compatible' as const, baseUrl: 'http://localhost/v1' };
    const apiKey = `provider-key:${JSON.stringify({ version: 1, target: JSON.stringify([provider.kind, provider.baseUrl]), apiKey: 'synthetic-bound-key' })}`;
    const seen: string[] = [];
    const fetcher: typeof fetch = async (_input, init) => {
      seen.push(new Headers(init?.headers).get('authorization') ?? '');
      return Response.json({ data: [{ id: 'm' }] });
    };
    await listModels({ ...provider, apiKey }, fetcher);
    expect(seen).toEqual(['Bearer synthetic-bound-key']);
    await expect(listModels({ ...provider, apiKey, baseUrl: 'http://localhost/other' }, fetcher)).rejects.toThrow(
      /not trusted/,
    );
    expect(seen).toHaveLength(1);
    expect(() => createModel({ ...provider, modelName: 'm', apiKey, baseUrl: 'http://localhost/other' })).toThrow(
      /not trusted/,
    );
  });

  it('fails closed for escaped upstream SSE errors without changing normal assistant text', async () => {
    const key = 'synthetic-secret';
    const encoded = Array.from(key, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
    const fetcher: typeof fetch = async () =>
      new Response(
        `data: ${JSON.stringify({ error: { message: `bad ${encoded}`, type: 'invalid_request_error', code: 'invalid_api_key', param: null } })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      );
    const result = await streamTurn({
      chat: createModel({ kind: 'openai-compatible', modelName: 'm', apiKey: key }, { fetch: fetcher }),
      system: '',
      messages: [{ role: 'user', content: 'hi' }],
      retry: { attempts: 1, baseMs: 0, maxMs: 0 },
    });
    expect(result.error).toBeDefined();
    expect(result.error?.message).not.toContain(encoded);
  });

  it('does not return arbitrary upstream error headers or multiply encoded body text', async () => {
    const key = 'synthetic/key';
    const encoded = encodeURIComponent(encodeURIComponent(key));
    const fetcher: typeof fetch = async () =>
      Response.json({ error: { message: `bad ${encoded}` } }, { status: 401, headers: { 'x-error': encoded } });
    const { redactingFetch } = await import('../providers');
    const response = await redactingFetch(key, fetcher)('http://localhost');
    expect(await response.text()).not.toContain(encoded);
    expect(response.headers.get('x-error')).toBeNull();
  });
  it('hides short keys even when echoed in JSON', async () => {
    const fetcher: typeof fetch = async () => Response.json({ error: { message: 'bad key xy' } }, { status: 401 });
    const result = await testConnection(
      { kind: 'openai-compatible', modelName: 'm', baseUrl: 'http://localhost/v1', apiKey: 'xy' },
      { fetch: fetcher },
    );
    expect(result.error).not.toContain('xy');
  });

  it('preserves streaming success without buffering', async () => {
    let release!: () => void;
    const wait = new Promise<void>(resolve => {
      release = resolve;
    });
    const encoder = new TextEncoder();
    const fetcher: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"id":"1","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}\n\n',
              ),
            );
            await wait;
            controller.enqueue(
              encoder.encode(
                'data: {"id":"1","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
              ),
            );
            controller.close();
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    let seen = '';
    const result = await streamTurn({
      chat: createModel({ kind: 'openai-compatible', modelName: 'm', apiKey: 'synthetic-key' }, { fetch: fetcher }),
      system: '',
      messages: [{ role: 'user', content: 'hi' }],
      onTextDelta: delta => {
        seen += delta;
        release();
      },
      retry: { attempts: 1, baseMs: 0, maxMs: 0 },
    });
    expect(seen).toBe('hello');
    expect(result.finish).toBe('stop');
  }, 5000);
  it('does not expose echoed credentials in model and list errors', async () => {
    const key = 'synthetic/key+"example';
    const fetcher: typeof fetch = async () =>
      Response.json({ error: { message: `bad ${key} ${encodeURIComponent(key)}` } }, { status: 401 });
    const spec = { kind: 'openai-compatible' as const, modelName: 'm', baseUrl: 'http://localhost/v1', apiKey: key };
    const result = await streamTurn({
      chat: createModel(spec, { fetch: fetcher }),
      system: '',
      messages: [{ role: 'user', content: 'hi' }],
      retry: { attempts: 1, baseMs: 0, maxMs: 0 },
    });
    const connection = await testConnection(spec, { fetch: fetcher });
    let listError = '';
    try {
      await listModels(spec, fetcher);
    } catch (error) {
      listError = String(error);
    }
    for (const text of [result.error?.message ?? '', connection.error ?? '', listError]) {
      expect(text).not.toContain(key);
      expect(text).not.toContain(encodeURIComponent(key));
    }
  });

  it('does not forward provider headers to a cross-origin redirect', async () => {
    let forwarded = false;
    const destination = createServer((_req, res) => {
      forwarded = true;
      res.end('{}');
    });
    await new Promise<void>(resolve => destination.listen(0, '127.0.0.1', resolve));
    const origin = createServer((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${(destination.address() as AddressInfo).port}/` });
      res.end();
    });
    await new Promise<void>(resolve => origin.listen(0, '127.0.0.1', resolve));
    try {
      const baseUrl = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;
      for (const kind of ['anthropic', 'gemini', 'openai-compatible'] as const) {
        await listModels({ kind, baseUrl, apiKey: 'synthetic-key' }).catch(() => undefined);
        await streamTurn({
          chat: createModel({ kind, modelName: 'm', baseUrl, apiKey: 'synthetic-key' }),
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          retry: { attempts: 1, baseMs: 0, maxMs: 0 },
        });
      }
      expect(forwarded).toBe(false);
    } finally {
      await Promise.all([
        new Promise<void>(resolve => origin.close(() => resolve())),
        new Promise<void>(resolve => destination.close(() => resolve())),
      ]);
    }
  });
});
