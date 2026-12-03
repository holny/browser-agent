import { defineCheck } from './registry';
import { assert, sleep } from './helpers';
import { openPanelTab, panel, scriptReplies } from './panel-chat';
import { FIXTURE_ORIGIN } from '../fixtures-config';

defineCheck({
  name: 'builtin-routing',
  title: 'Builtin and external model routing',
  description: 'An imported model runs directly on builtin, including defaults and switches, without a V2 session.',
  async run(args) {
    const keys = ['agent.agents', 'agent.settings', 'agent.providers'];
    const before = await chrome.storage.local.get(keys);
    const info = await (await fetch(`${FIXTURE_ORIGIN}/__v2mock/info`)).json();
    const ref = { providerId: 'ext-dba87c85', model: 'glm-5.3' };
    await fetch(`${FIXTURE_ORIGIN}/__v2mock/reset`, { method: 'POST' });
    await fetch(`${FIXTURE_ORIGIN}/__llm/reset`, { method: 'POST' });
    await chrome.storage.local.set({
      'agent.agents': [
        { id: 'routing-v2', kind: 'opencode-v2', name: 'Routing V2', url: info.url, directory: '/tmp/routing' },
      ],
      'agent.providers': [
        {
          id: ref.providerId,
          kind: 'openai-compatible',
          name: 'Imported provider',
          baseUrl: `${FIXTURE_ORIGIN}/__llm/v1`,
          models: [{ name: ref.model, overrides: { contextWindow: 32768 } }],
        },
      ],
      'agent.settings': {
        ...(before['agent.settings'] as object),
        uiLanguage: 'en',
        defaultAgentId: args.explicit ? 'routing-v2' : 'builtin',
        defaultModel: ref,
        reasoning: 'none',
        agentDirectory: '/tmp/routing',
      },
    });
    const tab = await openPanelTab();
    try {
      const initial = await panel(tab.id!, 'read');
      const defaultHonored = initial.buttons?.includes('Agent: Built-in agent') ?? false;
      if (args.explicit) {
        assert((await panel(tab.id!, 'select', { label: 'Agent', value: 'builtin' })).ok, 'Cannot select builtin');
      } else {
        assert(defaultHonored, `Builtin default ignored: ${JSON.stringify(initial.buttons)}`);
      }
      const waitTurn = async (token: string) => {
        const end = Date.now() + 20_000;
        for (;;) {
          const read = await panel(tab.id!, 'read');
          if (read.transcript.includes(token) && /ready|done/i.test(read.status)) return;
          const state = await (await fetch(`${FIXTURE_ORIGIN}/__v2mock/state`)).json();
          if (token.startsWith('DIRECT'))
            assert(state.sessions.length === 0, `Builtin created V2 session: ${JSON.stringify(state.sessions)}`);
          assert(Date.now() < end, `Turn did not finish: ${JSON.stringify(read)}`);
          await sleep(150);
        }
      };
      await scriptReplies([{ text: 'DIRECT-FIRST' }]);
      await panel(tab.id!, 'type-send', { text: 'Reply directly without tools.' });
      await waitTurn('DIRECT-FIRST');
      const directState = await (await fetch(`${FIXTURE_ORIGIN}/__v2mock/state`)).json();
      assert(directState.sessions.length === 0, 'Builtin created an external session');
      const requests = await (await fetch(`${FIXTURE_ORIGIN}/__llm/requests`)).json();
      assert(
        requests.some((r: { model: string }) => r.model === ref.model),
        'Imported model did not reach direct provider',
      );
      assert((await panel(tab.id!, 'select', { label: 'Agent', value: 'routing-v2' })).ok, 'Cannot switch to V2');
      await sleep(700);
      await panel(tab.id!, 'type-send', { text: 'Reply from external agent.' });
      await waitTurn('MOCK-V2-NO-ASK-SCRIPTED');
      const external = await (await fetch(`${FIXTURE_ORIGIN}/__v2mock/state`)).json();
      assert(external.sessions.length === 1, 'External selection did not create one V2 session');
      assert(
        external.sessions[0].model?.providerID === 'mock',
        `Builtin provider leaked into V2: ${JSON.stringify(external.sessions)}`,
      );
      await fetch(`${FIXTURE_ORIGIN}/__v2mock/reset`, { method: 'POST' });
      assert(
        (await panel(tab.id!, 'select', { label: 'Agent', value: 'builtin' })).ok,
        'Cannot switch back to builtin',
      );
      await scriptReplies([{ text: 'DIRECT-RETURN' }]);
      await sleep(300);
      await panel(tab.id!, 'type-send', { text: 'Reply directly again.' });
      await waitTurn('DIRECT-RETURN');
      const returned = await (await fetch(`${FIXTURE_ORIGIN}/__v2mock/state`)).json();
      assert(returned.sessions.length === 0, 'Switching back to builtin created a V2 session');
      const finalRequests = await (await fetch(`${FIXTURE_ORIGIN}/__llm/requests`)).json();
      assert(
        finalRequests.filter((r: { model: string }) => r.model === ref.model).length >= 2,
        'Switching back lost the imported model',
      );
      return {
        defaultHonored,
        importedModel: ref,
        builtinCreatedV2Sessions: 0,
        externalModel: external.sessions[0].model,
        switchedBack: true,
      };
    } finally {
      await chrome.tabs.remove(tab.id!).catch(() => undefined);
      await chrome.storage.local.set(before);
      const missing = keys.filter(key => !(key in before));
      if (missing.length) await chrome.storage.local.remove(missing);
    }
  },
});
