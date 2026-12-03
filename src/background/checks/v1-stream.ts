// V1 流式顺序诊断：对真实外部 V1 服务跑一轮对话，记录面板内容随时间的变化，
// 验证「思考过程」块先于正文出现（思考流式先行），而不是正文定稿后才渲染思考。
// 服务地址默认 http://127.0.0.1:4096，可用 --args 覆盖：{"url": "..."}
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { panel } from './panel-chat';

defineCheck({
  name: 'v1-stream',
  title: 'V1 streaming order',
  description:
    'Runs one turn against a real external V1 service and samples the panel while it streams: the Reasoning block must appear before the answer text does.',
  async run(args: { url?: string } = {}) {
    // --args 的 url 直达 run 参数；storage 的 nb.checkArgs 是旧通道，兜底兼容。
    const stored = (await chrome.storage.local.get('nb.checkArgs'))['nb.checkArgs'] as { url?: string } | undefined;
    const url = args.url ?? stored?.url ?? "http://127.0.0.1:4096";
    const directory = '/tmp/v1-stream-check';

    const before = await chrome.storage.local.get(['agent.agents', 'agent.settings']);
    const agentId = 'v1-check-agent';
    await chrome.storage.local.set({
      'agent.agents': [{ id: agentId, kind: 'opencode-v1', name: 'V1 check', url, directory }],
      'agent.settings': { defaultAgentId: agentId, agentDirectory: directory },
    });

    const fixture = await chrome.tabs.create({ url: 'http://localhost:8787/c-text.html', active: false });
    await waitForLoad(fixture.id!);
    // 面板 tab 不带 #tab=（与 panel-chat 一致）：测试钩子要注册在面板自己的 tab 上。
    const view = await chrome.tabs.create({ url: chrome.runtime.getURL('/sidepanel.html'), active: true });
    await waitForLoad(view.id!);
    await sleep(800);
    try {
      // 等面板的测试钩子就位：read 轮询至 body 非空（或 6 秒超时）。
      let initial: { ok?: boolean; body?: string; input?: string | null } | undefined;
      for (let i = 0; i < 24; i++) {
        initial = await panel(view.id!, 'read');
        if (initial?.body) break;
        await sleep(250);
      }
      if (!initial?.body) {
        const probed = await chrome.tabs.get(view.id!);
        throw new Error(
          JSON.stringify({
            phase: 'panel-never-answered',
            tabStatus: probed.status,
            tabUrl: probed.url,
          }),
        );
      }
      const sent = await panel(view.id!, 'type-send', { text: '用中文一句话回答1+1等于几' });
      if (!sent?.ok)
        throw new Error(
          JSON.stringify({
            phase: 'type-send',
            sentOk: sent?.ok ?? null,
            sentError: (sent as { error?: unknown } | undefined)?.error ?? null,
          }),
        );
      const samples: Array<{ reasoning: boolean; answer: boolean; at: number }> = [];
      const end = Date.now() + 45_000;
      let transcript = '';
      while (Date.now() < end) {
        const read = await panel(view.id!, 'read');
        transcript = read?.transcript ?? '';
        const body = read?.body ?? '';
        samples.push({
          reasoning: body.includes('Reasoning') || body.includes('思考过程'),
          answer: /=[ ]*2|等于\s*2/.test(body),
          at: Date.now(),
        });
        if (
          transcript.includes('MOCK') ||
          (/=[ ]*2|等于\s*2/.test(body) && body.includes('现在') && samples.length > 6)
        )
          break;
        if (read?.ok && read.body && /\bDone\b|完成/.test(body)) break;
        await sleep(250);
      }
      // 顺序判定：思考块的首现时刻必须不晚于正文的首现时刻（思考流式先行）。
      const reasoningAt = samples.find(s => s.reasoning)?.at;
      const answerAt = samples.find(s => s.answer)?.at;
      const report = {
        service: url,
        sawReasoningBlock: reasoningAt !== undefined,
        sawAnswer: answerAt !== undefined,
        orderOk: reasoningAt !== undefined && answerAt !== undefined && reasoningAt <= answerAt,
        samples: samples.length,
        firstReasoning: reasoningAt ? samples.findIndex(s => s.reasoning) : -1,
        firstAnswer: answerAt ? samples.findIndex(s => s.answer) : -1,
        transcript: transcript.slice(-300),
      };
      if (!report.sawReasoningBlock || !report.orderOk) {
        const last = await panel(view.id!, 'read');
        const image = await chrome.tabs.captureVisibleTab(view.windowId!, { format: 'png' }).catch(() => undefined);
        throw new Error(
          JSON.stringify({
            ...report,
            lastBody: (last?.body ?? '').slice(0, 700),
            lastTranscript: transcript.slice(-200),
            image,
          }),
        );
      }
      return report;
    } finally {
      await chrome.storage.local.set(before).catch(() => undefined);
      const missing = (['agent.agents', 'agent.settings'] as const).filter(key => !(key in before));
      if (missing.length) await chrome.storage.local.remove(missing).catch(() => undefined);
      await chrome.tabs.remove(view.id!).catch(() => undefined);
      await chrome.tabs.remove(fixture.id!).catch(() => undefined);
    }
  },
});
