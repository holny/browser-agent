import { buildSubagentTargets } from '@src/extension/subagent-targets';
import { resetProbeCache, runSubagent } from '@src/extension/subagent';
import { loadExternalProviders } from '@src/store/external-providers';
import { agentKeysStorage, agentsStorage, DEFAULT_SETTINGS, saveAgent, settingsStorage } from '@src/store/settings';
import { STORAGE_PREFIX } from '@src/store/identifiers';
import type { SubagentSessionRecord } from '@src/store/types';
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { defineCheck } from './registry';
import { assert, sleep, waitForLoad } from './helpers';
import { openPanelTab, panel } from './panel-chat';

type State = {
  requests: Array<{ path: string; method: string; directory: string | null }>;
  sessions: Array<{ id: string; directory: string }>;
  prompts?: unknown[];
};
const v1 = `${FIXTURE_ORIGIN}/__v1auth`;
const read = async (kind: string): Promise<State> =>
  (await fetch(kind === 'opencode-v1' ? `${v1}/__state` : `${FIXTURE_ORIGIN}/__v2mock/state`)).json();
const page = (op: string, extra: Record<string, unknown> = {}) =>
  chrome.runtime.sendMessage({ nbTest: 'options', op, ...extra }) as Promise<{ ok: boolean; body?: string }>;
async function until(check: () => Promise<boolean>, message: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await check())) {
    assert(Date.now() < deadline, message);
    await sleep(150);
  }
}

defineCheck({
  name: 'shared-directory',
  title: 'Shared project directory across legacy agents',
  description: 'Chrome settings, direct engines, subagents, imports and session boundaries use one shared directory.',
  async run() {
    const keys = ['agents', 'agent-keys', 'providers', 'keys', 'settings'].map(k => `${STORAGE_PREFIX}.${k}`);
    const before = await chrome.storage.local.get(keys);
    const tabs: number[] = [];
    const records: SubagentSessionRecord[] = [];
    try {
      await fetch(`${v1}/__reset`, { method: 'POST' });
      await fetch(`${FIXTURE_ORIGIN}/__v2mock/reset`, { method: 'POST' });
      const info = (await (await fetch(`${FIXTURE_ORIGIN}/__v2mock/info`)).json()) as { url: string };
      await agentsStorage.set([
        {
          id: 'shared-v1',
          name: 'Shared V1',
          kind: 'opencode-v1',
          url: v1,
          username: '用户',
          directory: '/tmp/shared-old-a',
        },
        { id: 'shared-v2', name: 'Shared V2', kind: 'opencode-v2', url: info.url, directory: '/tmp/shared-old-b' },
      ]);
      await agentKeysStorage.set({});
      await saveAgent((await agentsStorage.get())[0], ' fixture-密码🔐 ');
      await settingsStorage.set({ ...DEFAULT_SETTINGS, uiLanguage: 'en', defaultAgentId: 'shared-v1' });
      const originalAgents = JSON.stringify(await agentsStorage.get());
      const views = new Map<string, number>();
      for (const agent of await agentsStorage.get()) {
        await settingsStorage.set(s => ({ ...s, defaultAgentId: agent.id }));
        const tab = await openPanelTab();
        tabs.push(tab.id!);
        views.set(agent.id, tab.id!);
        await until(async () => (await panel(tab.id!, 'read')).body.includes(agent.name), 'Agent panel not ready');
      }
      const options = await chrome.tabs.create({ url: chrome.runtime.getURL('/options.html#agent'), active: true });
      tabs.push(options.id!);
      await waitForLoad(options.id!);
      await until(async () => (await page('read')).body?.includes('Shared V1') === true, 'Settings not ready');
      const runDirect = async (id: string, count: number) => {
        const tab = views.get(id)!;
        if (count === 1) {
          await settingsStorage.set(s => ({ ...s, defaultAgentId: id }));
          await until(
            async () =>
              (await panel(tab, 'read')).buttons?.includes(
                `Agent: ${id === 'shared-v1' ? 'Shared V1' : 'Shared V2'}`,
              ) === true,
            'Default agent not applied',
          );
        }
        const name = id === 'shared-v1' ? 'Shared V1' : 'Shared V2';
        const current = (await panel(tab, 'read')).buttons?.find(b => b.startsWith('Agent: '));
        if (current !== `Agent: ${name}`) {
          await panel(tab, 'click', { label: current?.slice(7) });
          await panel(tab, 'click', { label: name });
          await until(
            async () => (await panel(tab, 'read')).buttons?.includes(`Agent: ${name}`) === true,
            'Agent selection not applied',
          );
        }
        await panel(tab, 'type-send', { text: `Shared directory turn ${count}` });
        if (id === 'shared-v1') {
          try {
            await until(async () => (await panel(tab, 'read')).status === 'Needs you', 'V1 permission missing');
          } catch (error) {
            throw new Error(
              `${String(error)} turn ${count}: ${JSON.stringify(await panel(tab, 'read'))}; ${JSON.stringify(await read('opencode-v1'))}`,
            );
          }
          await panel(tab, 'click', { label: 'Allow' });
        }
        const token = id === 'shared-v1' ? 'V1-AUTH-DONE' : 'MOCK-V2-NO-ASK-SCRIPTED';
        try {
          await until(
            async () => (await panel(tab, 'read')).transcript.split(token).length > count,
            `${id} did not finish`,
          );
        } catch (error) {
          throw new Error(
            `${String(error)} turn ${count}: ${JSON.stringify(await panel(tab, 'read'))}; ${JSON.stringify(await read(id === 'shared-v1' ? 'opencode-v1' : 'opencode-v2'))}`,
          );
        }
        await sleep(400);
      };
      for (const [phase, directory] of ['/tmp/shared-old-a', '/tmp/shared-new'].entries()) {
        const beforeHealth = new Map<string, State>();
        for (const agent of await agentsStorage.get()) beforeHealth.set(agent.id, await read(agent.kind));
        if (phase) {
          assert((await page('fill', { label: 'Project directory', text: directory })).ok, 'Directory field missing');
          assert((await page('click', { label: 'Save directory' })).ok, 'Directory save missing');
          await until(
            async () => (await settingsStorage.get()).agentDirectory === directory,
            'Global directory not saved',
          );
        }
        for (const agent of await agentsStorage.get()) {
          await until(
            async () =>
              (await read(agent.kind)).requests.some(
                r =>
                  r.path === (agent.kind === 'opencode-v1' ? '/heartbeat' : '/api/info') && r.directory === directory,
              ),
            `${agent.kind} health ignored shared directory ${directory}`,
          );
          const healthState = await read(agent.kind);
          assert(
            healthState.sessions.length === beforeHealth.get(agent.id)!.sessions.length,
            'Health created a session',
          );
          assert(
            !healthState.requests
              .slice(beforeHealth.get(agent.id)!.requests.length)
              .some(r => r.method !== 'GET' && r.path !== '/heartbeat'),
            'Health or directory save mutated workspace',
          );
        }
        for (const agent of await agentsStorage.get()) {
          const start = (await read(agent.kind)).requests.length;
          await loadExternalProviders(agent);
          await runDirect(agent.id, phase + 1);
          const chain = buildSubagentTargets(
            await agentsStorage.get(),
            await settingsStorage.get(),
            await agentKeysStorage.get(),
          ).filter(a => a.id === agent.id);
          const deps = {
            conversationId: `shared-child-${agent.id}`,
            chain,
            timeoutSec: 15,
            autoAllow: false,
            ask: async () => 'approve' as const,
            report: () => undefined,
            pageContext: async () => ({ status: 'unavailable' as const, text: 'No page' }),
            readSessions: async () => records.filter(r => r.agentId === agent.id),
            writeSession: async (record: SubagentSessionRecord) => {
              records.push(record);
            },
            signal: new AbortController().signal,
          };
          resetProbeCache();
          const child = await runSubagent({ description: 'Shared child', prompt: 'Complete fixture' }, deps);
          assert(!child.isError, `Child failed: ${child.text}`);
          if (phase) {
            const old = records.find(r => r.agentId === agent.id && r.directory !== directory)!;
            const prior = await read(agent.kind);
            const result = await runSubagent(
              { description: 'Old child', prompt: 'Must not run', sessionID: old.sessionId },
              deps,
            );
            assert(result.isError, 'Old child resumed across directories');
            const after = await read(agent.kind);
            assert(after.sessions.length === prior.sessions.length, 'Rejected child created a session');
            assert(
              after.requests.filter(r => r.method === 'POST').length ===
                prior.requests.filter(r => r.method === 'POST').length,
              'Rejected child mutated service',
            );
          }
          const state = await read(agent.kind);
          const scoped = state.requests
            .slice(start)
            .filter(r =>
              agent.kind === 'opencode-v1'
                ? ['/provider', '/agent', '/path'].includes(r.path)
                : ['/api/model', '/api/agent'].includes(r.path),
            );
          assert(
            scoped.length > 0 && scoped.every(r => r.directory === directory),
            `${agent.kind} unscoped requests: ${JSON.stringify(scoped)}`,
          );
          assert(
            state.sessions.every(s => ['/tmp/shared-old-a', ...(phase ? [directory] : [])].includes(s.directory)),
            `${agent.kind} used distinct legacy directory`,
          );
          assert(
            state.sessions.filter(s => s.directory === directory).length === 2,
            `${agent.kind} direct session was not invalidated: ${JSON.stringify(state.sessions)}`,
          );
        }
      }
      assert(
        JSON.stringify(await agentsStorage.get()) === originalAgents,
        'Global directory update rewrote legacy agents',
      );
      for (const agent of await agentsStorage.get()) {
        const count = (await read(agent.kind)).sessions.length;
        await runDirect(agent.id, 3);
        assert((await read(agent.kind)).sessions.length === count, 'Unchanged directory did not reuse direct session');
      }
      return {
        legacySharedFallback: true,
        globalUpdate: true,
        directSessionInvalidation: true,
        unchangedSessionReuse: true,
        rejectedChildNoWrites: true,
      };
    } finally {
      for (const tab of tabs) await chrome.tabs.remove(tab).catch(() => undefined);
      await chrome.storage.local.set(before);
      const missing = keys.filter(k => !(k in before));
      if (missing.length) await chrome.storage.local.remove(missing);
      resetProbeCache();
    }
  },
});
