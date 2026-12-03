// 端到端复现「停止无效」：真面板发送长任务，流式 3 秒后点停止，采样转写长度验证是否真的停了。
import { defineCheck } from './registry';
import { openPanelTab, panel } from './panel-chat';
import { sleep } from './helpers';
import { BUILTIN_AGENT_ID, settingsStorage } from '@src/store/settings';

defineCheck({
  name: 'v2-stop-check',
  title: 'V2 stop button end-to-end',
  description:
    'Sends a long generation task on the real V2 service, clicks Stop while it streams and samples the transcript: the text must stop growing shortly after.',
  async run(args: Record<string, unknown> = {}) {
    const url = String(args.url ?? 'http://127.0.0.1:4096');
    const directory = String(args.directory ?? '');
    if (!directory) return { ok: false, error: 'missing args.directory' };
    const agentId = 'nb-v2-stop-check';
    const modelValue = String(args.model ?? 'openai:gpt-6.1-sol');
    const before = await chrome.storage.local.get(['agent.agents', 'agent.settings']);
    await chrome.storage.local.set({
      'agent.agents': [{ id: agentId, kind: 'opencode-v2', name: 'V2 stop check', url, directory }],
      'agent.settings': {
        ...((await chrome.storage.local.get('agent.settings'))['agent.settings'] ?? {}),
        defaultAgentId: agentId,
        defaultModel: { providerId: modelValue.split(':')[0], model: modelValue.split(':')[1] },
      },
    });
    const tab = await openPanelTab();
    try {
      await sleep(1500);
      await panel(tab.id!, 'select', { label: 'Model', value: modelValue });
      await sleep(300);
      await panel(tab.id!, 'type-send', { text: '从 1 数到 300，每个数字单独一行，不要省略任何数字，也不要解释。' });
      // 等正文真的开始流式增长（而不是思考阶段），再点停止——复现用户的场景。
      const deadline = Date.now() + 60_000;
      let tail = '';
      let grew = false;
      while (Date.now() < deadline) {
        await sleep(400);
        tail = (await panel(tab.id!, 'read')).transcript ?? '';
        if (tail.length > 120) {
          grew = true;
          break;
        }
      }
      if (!grew) return { ok: false, error: 'the model never streamed answer text within 60s (timeout, not a stop failure)', transcript: tail.slice(-200) };
      let click = { ok: false } as { ok?: boolean };
      if (String(args.click ?? 'true') !== 'false') click = await panel(tab.id!, 'click', { label: 'Stop' });
      const samples: number[] = [tail.length];
      for (let i = 0; i < 16; i++) {
        await sleep(500);
        samples.push(((await panel(tab.id!, 'read')).transcript ?? '').length);
      }
      const stopped = samples.every((n, i) => i === 0 || n <= samples[i - 1]! + 5);
      return {
        ok: !!click.ok && stopped && grew,
        grewBeforeStop: grew,
        clickOk: click.ok,
        beforeLen: before.length,
        samples,
        transcript: ((await panel(tab.id!, 'read')).transcript ?? '').slice(-260),
      };
    } finally {
      await chrome.storage.local.set(before).catch(() => undefined);
      await settingsStorage.set(s => ({ ...s, defaultAgentId: BUILTIN_AGENT_ID }));
      await import('@src/store/settings').then(m => void m.settingsStorage.get());
      await chrome.tabs.remove(tab.id!).catch(() => undefined);
    }
  },
});
