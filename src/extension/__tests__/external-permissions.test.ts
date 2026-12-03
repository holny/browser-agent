import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listPermissions, replyPermission } from '@src/opencode-v1';
import type * as V1 from '@src/opencode-v1';
import { listSessionPermissions, replySessionPermission } from '@src/opencode-v2';
import type * as V2 from '@src/opencode-v2';
import { createExternalPermissionBridge } from '../external-permissions';

vi.mock('@src/opencode-v1', async original => ({
  ...(await original<typeof V1>()),
  listPermissions: vi.fn(async () => []),
  replyPermission: vi.fn(async () => undefined),
}));
vi.mock('@src/opencode-v2', async original => ({
  ...(await original<typeof V2>()),
  listSessionPermissions: vi.fn(async () => []),
  replySessionPermission: vi.fn(async () => undefined),
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(replyPermission).mockReset().mockResolvedValue(undefined);
  vi.mocked(replySessionPermission).mockReset().mockResolvedValue(undefined);
  vi.mocked(listPermissions).mockReset().mockResolvedValue([]);
  vi.mocked(listSessionPermissions).mockReset().mockResolvedValue([]);
});
afterEach(() => vi.useRealTimers());

function setup(kind: 'opencode-v1' | 'opencode-v2', autoAllow = false) {
  const controller = new AbortController();
  const cards: Array<{ data: Record<string, unknown>; signal: AbortSignal; resolve: (answer: unknown) => void }> = [];
  const ask = vi.fn(
    (data: Record<string, unknown>, signal: AbortSignal) =>
      new Promise(resolve => cards.push({ data, signal, resolve })),
  );
  const onError = vi.fn();
  const onWaiting = vi.fn();
  const bridge = createExternalPermissionBridge({
    kind,
    baseUrl: 'http://localhost:4096',
    directory: '/project',
    sessionId: 'ses_main',
    signal: controller.signal,
    ask,
    autoAllow,
    onError,
    onWaiting,
  });
  const event = (id = 'per_a', sid = 'ses_main', remember = true) =>
    kind === 'opencode-v1'
      ? {
          type: 'permission.asked',
          properties: {
            id,
            sessionID: sid,
            permission: 'edit',
            patterns: ['file.ts'],
            always: remember ? ['*.ts'] : [],
          },
        }
      : {
          type: 'permission.asked',
          id,
          sessionID: sid,
          action: 'edit',
          resources: ['file.ts'],
          save: remember ? ['*.ts'] : [],
        };
  const replied = (id = 'per_a', sid = 'ses_main') =>
    bridge.handle(
      kind === 'opencode-v1'
        ? { type: 'permission.replied', properties: { requestID: id, sessionID: sid } }
        : { type: 'permission.replied', requestID: id, sessionID: sid },
    );
  const replies = () =>
    kind === 'opencode-v1'
      ? vi.mocked(replyPermission).mock.calls.map(([o]) => o.reply)
      : vi.mocked(replySessionPermission).mock.calls.map(([o]) => o.decision);
  return { bridge, controller, cards, ask, onError, onWaiting, event, replied, replies };
}

describe.each(['opencode-v1', 'opencode-v2'] as const)('%s permission bridge', kind => {
  it.each([
    ['approve', 'once'],
    ['approve-always', 'always'],
    ['decline', 'reject'],
  ])('maps %s to %s and retains deduplication after reply', async (answer, decision) => {
    const t = setup(kind);
    t.bridge.handle(t.event());
    t.cards[0].resolve(answer);
    await vi.advanceTimersByTimeAsync(0);
    t.bridge.handle(t.event());
    expect(t.ask).toHaveBeenCalledTimes(1);
    expect(t.replies()).toEqual([decision]);
    expect(t.cards[0].signal.aborted).toBe(true);
    expect(t.cards[0].data).toMatchObject({
      description: 'edit: file.ts',
      sourceAgent: kind,
      sessionId: 'ses_main',
      canRemember: true,
    });
    t.bridge.close();
  });

  it('does not offer or accept persistent permission without save patterns', async () => {
    const t = setup(kind);
    t.bridge.handle(t.event('per_a', 'ses_main', false));
    expect(t.cards[0].data.canRemember).toBe(false);
    t.cards[0].resolve('approve-always');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.replies()).toEqual(['reject']);
    t.bridge.close();
  });

  it('auto allows once only without creating a card', async () => {
    const t = setup(kind, true);
    t.bridge.handle(t.event());
    await vi.advanceTimersByTimeAsync(0);
    expect(t.ask).not.toHaveBeenCalled();
    expect(t.replies()).toEqual(['once']);
    t.bridge.close();
  });

  it('scopes duplicate IDs by session and counts concurrent cards', async () => {
    const t = setup(kind);
    t.bridge.handle(t.event('per_a', 'ses_other'));
    expect(t.ask).not.toHaveBeenCalled();
    t.bridge.addSession('ses_other');
    t.bridge.handle(t.event());
    t.bridge.handle(t.event('per_a', 'ses_other'));
    expect(t.onWaiting.mock.calls).toEqual([[true]]);
    t.replied();
    expect(t.cards[0].signal.aborted).toBe(true);
    expect(t.cards[1].signal.aborted).toBe(false);
    expect(t.onWaiting.mock.calls).toEqual([[true]]);
    t.replied('per_a', 'ses_other');
    expect(t.onWaiting.mock.calls).toEqual([[true], [false]]);
    t.cards.forEach(card => card.resolve('approve'));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.replies()).toEqual([]);
    t.bridge.close();
  });

  it('rejects and dismisses after the default 120 second deadline', async () => {
    const t = setup(kind);
    t.bridge.handle(t.event());
    await vi.advanceTimersByTimeAsync(119_999);
    expect(t.replies()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.cards[0].signal.aborted).toBe(true);
    expect(t.replies()).toEqual(['reject']);
    t.cards[0].resolve('approve');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.replies()).toEqual(['reject']);
    t.bridge.close();
  });

  it('withdraws on Stop and reports failed rejection delivery after exactly one retry', async () => {
    const t = setup(kind);
    vi.mocked(replyPermission).mockRejectedValue(new Error('offline'));
    vi.mocked(replySessionPermission).mockRejectedValue(new Error('offline'));
    t.bridge.handle(t.event());
    t.controller.abort();
    expect(t.cards[0].signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(150);
    expect(t.replies()).toEqual(['reject', 'reject']);
    expect(t.onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringContaining('delivery is unknown: offline') }),
    );
    t.cards[0].resolve('approve');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.replies()).toHaveLength(2);
  });

  it('refreshes pending requests and does not duplicate live asks', async () => {
    const t = setup(kind);
    if (kind === 'opencode-v1') {
      vi.mocked(listPermissions).mockResolvedValue(
        (t.event().properties as Record<string, unknown>) ? [t.event().properties as Record<string, unknown>] : [],
      );
    } else {
      vi.mocked(listSessionPermissions).mockResolvedValue([
        { id: 'per_a', sessionID: 'ses_main', action: 'edit', resources: ['file.ts'], save: ['*.ts'] },
      ]);
    }
    t.bridge.handle(t.event());
    await t.bridge.refresh();
    expect(t.ask).toHaveBeenCalledTimes(1);
    t.bridge.close();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('never retries an approval after Stop', async () => {
    const t = setup(kind);
    let fail: (error: Error) => void = () => undefined;
    const pending = new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
    if (kind === 'opencode-v1') vi.mocked(replyPermission).mockReturnValueOnce(pending);
    else vi.mocked(replySessionPermission).mockReturnValueOnce(pending);
    t.bridge.handle(t.event());
    t.cards[0].resolve('approve');
    await vi.advanceTimersByTimeAsync(0);
    t.controller.abort();
    fail(new Error('delivery failed'));
    await vi.advanceTimersByTimeAsync(150);
    expect(t.replies()).toEqual(['once', 'reject']);
    expect(t.onError).not.toHaveBeenCalled();
  });
});
