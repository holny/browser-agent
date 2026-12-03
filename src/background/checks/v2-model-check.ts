// 端到端复现：真面板里把模型切到指定项再发送，读统计行的实际模型，验证「选什么跑什么」。
import { defineCheck } from './registry';
import { openPanelTab, panel } from './panel-chat';
import { sleep } from './helpers';
import { BUILTIN_AGENT_ID, settingsStorage } from '@src/store/settings';

defineCheck({
  name: 'v2-model-check',
  title: 'V2 chosen model end-to-end',
  description:
    'Picks a model in the panel menu, sends a message on the real V2 service and reads the reply stats line: the model that ran must be the model that was picked.',
  async run(args: Record<string, unknown> = {}) {
    const url = String(args.url ?? 'http://127.0.0.1:4096');
    const directory = String(args.directory ?? '');
    if (!directory) return { ok: false, error: 'missing args.directory' };
    const modelValue = String(args.model ?? 'openai:gpt-6.1-sol');
    const agentId = 'nb-v2-model-check';
    await chrome.storage.local.set({
      'agent.agents': [{ id: agentId, kind: 'opencode-v2', name: 'V2 model check', url, directory }],
      'agent.settings': {
        ...((await chrome.storage.local.get('agent.settings'))['agent.settings'] ?? {}),
        defaultAgentId: agentId,
        defaultModel: { providerId: modelValue.split(':')[0], model: modelValue.split(':')[1] },
      },
    });
    const tab = await openPanelTab();
    try {
      await sleep(1500);
      const pick = await panel(tab.id!, 'select', { label: 'Model', value: modelValue });
      await sleep(300);
      await panel(tab.id!, 'type-send', { text: '用中文一句话回答1+1等于几' });
      const deadline = Date.now() + 180_000;
      let read = await panel(tab.id!, 'read');
      while (Date.now() < deadline) {
        await sleep(2000);
        read = await panel(tab.id!, 'read');
        if (/ready|done/i.test(read.status ?? '') && (read.transcript ?? '').includes('=')) break;
      }
      const transcript = read.transcript ?? '';
      const statsLine = transcript.split('\n').find(l => /tok/.test(l) && (/TTFT/.test(l) || /t\/s/.test(l))) ?? '';
      return {
        ok: /gpt-6\.1-sol/i.test(statsLine),
        pickedOk: pick.ok,
        statsLine,
        transcript: transcript.slice(-260),
      };
    } finally {
      await settingsStorage.set(s => ({ ...s, defaultAgentId: BUILTIN_AGENT_ID }));
      await import('@src/store/settings').then(m => void m.settingsStorage.get());
      await chrome.tabs.remove(tab.id!).catch(() => undefined);
    }
  },
});
