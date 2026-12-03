import { afterEach, describe, expect, it, vi } from 'vitest';
import { subscribeEvents } from '../index';

afterEach(() => vi.unstubAllGlobals());

describe('V1 event stream', () => {
  it('parses fragmented CRLF, CR and multiline data with Unicode', async () => {
    const bytes = new TextEncoder().encode(
      ':keepalive\r\ndata:{"type":\r\ndata: "中文","properties":{}}\r\n\r\ndata:{"type":"second","properties":{}}\r\r',
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
                controller.close();
              },
            }),
          ),
      ),
    );
    const events: string[] = [];
    await subscribeEvents({
      baseUrl: 'http://localhost',
      directory: '/',
      signal: new AbortController().signal,
      onEvent: event => events.push(event.type),
    });
    await expect.poll(() => events).toEqual(['中文', 'second', 'stream.ended']);
  });

  it('does not fetch when already aborted', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const controller = new AbortController();
    controller.abort();
    await expect(
      subscribeEvents({
        baseUrl: 'http://localhost',
        directory: '/',
        signal: controller.signal,
        onEvent: () => undefined,
      }),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('removes the abort listener if fetching fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')));
    const signal = new AbortController().signal;
    const remove = vi.spyOn(signal, 'removeEventListener');
    await expect(
      subscribeEvents({ baseUrl: 'http://localhost', directory: '/', signal, onEvent: () => undefined }),
    ).rejects.toThrow();
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('ends loudly on an oversized pending frame', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(`data:${'x'.repeat(2 * 1024 * 1024)}`));
              },
            }),
          ),
      ),
    );
    const events: Array<{ type: string; properties: Record<string, unknown> }> = [];
    await subscribeEvents({
      baseUrl: 'http://localhost',
      directory: '/',
      signal: new AbortController().signal,
      onEvent: event => events.push(event),
    });
    await expect.poll(() => events).toContainEqual({ type: 'stream.ended', properties: { reason: 'frame_too_large' } });
  });
});
