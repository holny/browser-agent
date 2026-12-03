import { FIXTURE_ORIGIN } from '../fixtures-config';
import { defineCheck } from './registry';
import { assert, sleep } from './helpers';
import { openPanelTab, panel, scriptReplies, seedFixtureModel } from './panel-chat';
import { resetProbeCache } from '@src/extension/subagent';
import { agentKeyOf, bindAgentPassword, type AgentConfig } from '@src/store/settings';

defineCheck({
  name: 'subagent-recovery',
  title: 'Explicit parent-selected child model recovery',
  description:
    'Scripted parent model sees a failed default, explicitly switches models, and resumes V1/V2 only after checks.',
  async run() {
    const keys = ['agent.agents', 'agent.agent-keys', 'agent.settings', 'agent.providers'];
    const before = await chrome.storage.local.get(keys);
    const tabs: number[] = [];
    const result: Record<string, boolean> = {};
    try {
      for (const kind of ['opencode-v1', 'opencode-v2'] as const) {
        resetProbeCache();
        await seedFixtureModel();
        const v1 = kind === 'opencode-v1';
        await fetch(`${FIXTURE_ORIGIN}/${v1 ? '__v1auth/__reset' : '__v2mock/reset'}`, { method: 'POST' });
        const v2Info = (await (await fetch(`${FIXTURE_ORIGIN}/__v2mock/info`)).json()) as { url: string };
        const id = v1 ? 'recovery-v1' : 'recovery-v2';
        const agent: AgentConfig = {
          id,
          kind,
          name: id,
          url: v1 ? `${FIXTURE_ORIGIN}/__v1auth` : v2Info.url,
          directory: '/tmp/recovery',
          ...(v1 ? { username: '用户' } : {}),
        };
        const settings = (await chrome.storage.local.get('agent.settings'))['agent.settings'] as object;
        await chrome.storage.local.set({
          'agent.agents': [agent],
          'agent.agent-keys': v1 ? { [agentKeyOf(id)]: bindAgentPassword(agent, ' fixture-密码🔐 ') } : {},
          'agent.settings': {
            ...settings,
            defaultAgentId: 'builtin',
            agentDirectory: '/tmp/recovery',
            uiLanguage: 'en',
          },
        });
        const sessionID = v1 ? 'ses_auth_1' : 'ses_m1';
        await scriptReplies([
          {
            toolCalls: [
              { name: 'subagent', input: { description: 'Recovery default', prompt: 'RECOVERY-CHILD-TASK' } },
            ],
          },
          {
            toolCalls: [
              { name: 'subagent', input: { description: 'Recovery unsafe', prompt: 'RECOVERY-CHILD-TASK', sessionID } },
            ],
          },
          {
            toolCalls: [
              {
                name: 'subagent',
                input: {
                  description: 'Recovery alternative',
                  prompt: 'RECOVERY-CHILD-TASK',
                  sessionID,
                  recoveryChecked: true,
                  providerID: v1 ? 'auth-provider' : 'mock',
                  modelID: v1 ? 'auth-model' : 'mock-model',
                },
              },
            ],
          },
          { text: `RECOVERY-PARENT-DONE-${kind}` },
        ]);
        const tab = await openPanelTab();
        tabs.push(tab.id!);
        await panel(tab.id!, 'type-send', {
          text: 'Run the fixture task and recover safely with a different model after failure.',
        });
        const end = Date.now() + 25_000;
        let read = await panel(tab.id!, 'read');
        while (!read.transcript.includes(`RECOVERY-PARENT-DONE-${kind}`) && Date.now() < end) {
          await sleep(100);
          read = await panel(tab.id!, 'read');
        }
        assert(read.transcript.includes(`RECOVERY-PARENT-DONE-${kind}`), `${kind} recovery did not finish`);
        const requests = (await (await fetch(`${FIXTURE_ORIGIN}/__llm/requests`)).json()) as Array<{
          messages: Array<{ role: string; content?: unknown }>;
        }>;
        const toolText = requests
          .flatMap(request =>
            request.messages.filter(message => message.role === 'tool').map(message => JSON.stringify(message.content)),
          )
          .join('\n');
        assert(
          toolText.replaceAll('\\', '').includes('"category":"network"'),
          `${kind} parent did not receive structured failure`,
        );
        assert(toolText.includes('explicit different providerID and modelID'), `${kind} recovery instruction missing`);
        assert(toolText.includes('Recovery blocked'), `${kind} unchanged retry was not blocked`);
        assert(toolText.includes('RECOVERY-CHILD-DONE'), `${kind} alternative model did not complete`);
        assert(
          !toolText.includes('RECOVERY-USER-ECHO') && !toolText.includes('private.invalid'),
          `${kind} user echo or URL leaked into result`,
        );
        const state = (await (
          await fetch(`${FIXTURE_ORIGIN}/${v1 ? '__v1auth/__state' : '__v2mock/state'}`)
        ).json()) as {
          sessions: Array<{ model?: { providerID: string; modelID?: string; id?: string }; attempts?: number }>;
          prompts?: unknown[];
          requests?: Array<{ path: string; method: string }>;
        };
        assert(state.sessions.length === 1, `${kind} recovery created another session`);
        assert(
          state.sessions[0].model?.providerID === (v1 ? 'auth-provider' : 'mock'),
          `${kind} explicit alternative was not applied`,
        );
        assert(
          (v1 ? state.sessions[0].attempts : state.prompts?.length) === 2,
          `${kind} silently replayed or dispatched unsafe retry`,
        );
        result[kind] = true;
      }
      return { ...result, scriptedParent: true, autonomousModelSelectionNotProven: true };
    } finally {
      for (const tab of tabs) await chrome.tabs.remove(tab).catch(() => undefined);
      await chrome.storage.local.set(before);
      const missing = keys.filter(key => !(key in before));
      if (missing.length) await chrome.storage.local.remove(missing);
    }
  },
});
