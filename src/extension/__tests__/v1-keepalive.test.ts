import { afterEach, expect, it, vi } from 'vitest';
import { agentKeyOf, agentKeysStorage, agentsStorage } from '@src/store/settings';
import { startV1Heartbeats } from '../v1-keepalive';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('authenticates initial and periodic heartbeats and follows credential changes', async () => {
  vi.useFakeTimers();
  const agent = {
    id: 'heartbeat-agent',
    kind: 'opencode-v1' as const,
    name: 'V1',
    url: 'http://localhost:4096',
    username: '用户',
  };
  let password = ' 心跳🔐 ';
  vi.spyOn(agentsStorage, 'get').mockResolvedValue([agent]);
  vi.spyOn(agentKeysStorage, 'get').mockImplementation(async () => ({ [agentKeyOf(agent.id)]: password }));
  let credentialsChanged: () => void = () => undefined;
  vi.spyOn(agentsStorage, 'subscribe').mockReturnValue(() => undefined);
  vi.spyOn(agentKeysStorage, 'subscribe').mockImplementation(callback => {
    credentialsChanged = callback;
    return () => undefined;
  });
  const fetch = vi.fn(async (url: string | URL, init: RequestInit) => {
    expect(String(url)).toBe(`${agent.url}/heartbeat`);
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init.headers).get('authorization')).toBe(
      `Basic ${Buffer.from(`用户:${password}`).toString('base64')}`,
    );
    return new Response(null, { status: 200 });
  });
  vi.stubGlobal('fetch', fetch);
  startV1Heartbeats();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  password = 'new-fixture-password';
  credentialsChanged();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledTimes(4);
});
