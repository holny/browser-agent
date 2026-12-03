import { runSubagent, resetProbeCache } from '@src/extension/subagent';
import { buildSubagentTargets } from '@src/extension/subagent-targets';
import {
  resolveAgentPassword,
  agentKeysStorage,
  agentsStorage,
  DEFAULT_SETTINGS,
  providersStorage,
  saveAgent,
  settingsStorage,
} from '@src/store/settings';
import type { SubagentSessionRecord } from '@src/store/types';
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { defineCheck } from './registry';
import { assert, sleep, waitForLoad } from './helpers';
import { openPanelTab, panel, scriptReplies, seedFixtureModel } from './panel-chat';
import { STORAGE_PREFIX } from '@src/store/identifiers';
import { resolveModel } from '@src/extension/models';
import { streamTurn } from '@src/llm';
import type { ChildDisplay } from '@src/ui/protocol';

const baseUrl = `${FIXTURE_ORIGIN}/__v1auth`;
const password = ' fixture-密码🔐 ';
const page = (op: string, extra: Record<string, unknown> = {}) =>
  chrome.runtime.sendMessage({ nbTest: 'options', op, ...extra }) as Promise<{
    ok: boolean;
    body?: string;
    value?: string;
    type?: string;
    healthLabels?: string[];
  }>;

async function until(check: () => Promise<boolean>, reason: string): Promise<void> {
  const end = Date.now() + 12_000;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(reason);
}

defineCheck({
  name: 'v1-auth',
  title: 'V1 service password end to end',
  description:
    'Authenticated add/edit/reload, health, imports, model and agent menus, direct sessions and resumed subagents with permission SSE.',
  async run() {
    const storageKeys = ['agents', 'agent-keys', 'providers', 'keys', 'settings'].map(
      key => `${STORAGE_PREFIX}.${key}`,
    );
    const before = await chrome.storage.local.get(storageKeys);
    const tabs: number[] = [];
    try {
      await fetch(`${baseUrl}/__reset`, { method: 'POST' });
      await agentsStorage.set([]);
      await agentKeysStorage.set({});
      await providersStorage.set([]);
      await settingsStorage.set({ ...DEFAULT_SETTINGS, uiLanguage: 'en', agentDirectory: '/tmp/v1-auth' });
      const options = await chrome.tabs.create({ url: chrome.runtime.getURL('/options.html#agent'), active: true });
      tabs.push(options.id!);
      await waitForLoad(options.id!);
      await until(async () => (await page('read')).body?.includes('Add agent') === true, 'Settings did not load');
      assert((await page('select', { label: 'Type', value: 'opencode-v1' })).ok, 'Cannot select V1');
      await page('click', { label: 'Add agent' });
      await sleep(150);
      assert((await page('field', { label: 'Service password' })).type === 'password', 'V1 password is not masked');
      await page('fill', { label: 'Agent service address', text: baseUrl });
      await page('fill', { label: 'Name', text: 'Authenticated V1' });
      await page('fill', { label: 'Service username', text: '用户' });
      await page('fill', { label: 'Service password', text: 'wrong-fixture-password' });
      await page('click', { label: 'Save' });
      await until(
        async () => (await page('read')).body?.includes('The service password is not correct.') === true,
        'Wrong password was not rejected',
      );
      assert((await agentsStorage.get()).length === 0, 'Rejected draft was published');
      await page('fill', { label: 'Service password', text: password });
      await page('click', { label: 'Save' });
      await until(async () => (await agentsStorage.get()).length === 1, 'Authenticated draft was not saved');
      const [agent] = await agentsStorage.get();
      assert(
        resolveAgentPassword(await agentKeysStorage.get(), agent) === password,
        'Final draft ID lost its credentials',
      );
      assert(!JSON.stringify(agent).includes(password), 'Password leaked into agent config');
      await until(
        async () => (await providersStorage.get()).some(p => p.models.some(m => m.name === 'auth-model')),
        'Authenticated import failed',
      );
      const imported = (await providersStorage.get()).find(p => p.models.some(m => m.name === 'auth-model'))!;
      await fetch(`${FIXTURE_ORIGIN}/__llm/script`, {
        method: 'POST',
        body: JSON.stringify({ replies: [{ text: 'MODEL-KEY-DONE' }] }),
      });
      const resolved = await resolveModel({
        model: { providerId: imported.id, model: 'auth-model' },
        reasoning: 'none',
      });
      const inference = await streamTurn({
        chat: resolved.chat,
        system: '',
        messages: [{ role: 'user', content: 'Check model key, not service password.' }],
        retry: { attempts: 1, baseMs: 0, maxMs: 0 },
      });
      assert(inference.text === 'MODEL-KEY-DONE', 'Authenticated imported model inference failed');
      const credentials = (await (await fetch(`${FIXTURE_ORIGIN}/__llm/credentials`)).json()) as Array<{
        authenticatedImport: boolean;
        servicePassword: boolean;
      }>;
      assert(
        credentials.at(-1)?.authenticatedImport === true && credentials.at(-1)?.servicePassword === false,
        'Model request used the service password instead of its imported model key',
      );
      await page('fill', { label: 'Name', text: 'Authenticated V1 edited' });
      await page('click', { label: 'Save' });
      await until(async () => (await agentsStorage.get())[0]?.name.endsWith('edited'), 'Edit did not save');
      await chrome.tabs.reload(options.id!);
      await waitForLoad(options.id!);
      await until(
        async () => (await page('field', { label: 'Service password' })).value === password,
        'Reload lost password',
      );
      assert((await page('field', { label: 'Service username' })).value === '用户', 'Reload lost username');
      await until(
        async () => (await page('read')).healthLabels?.some(label => label.startsWith('Online')) === true,
        'Authenticated health indicator is not online',
      );
      await page('click', { label: 'Test connection' });
      await settingsStorage.set(s => ({ ...s, defaultAgentId: agent.id }));
      const view = await openPanelTab();
      tabs.push(view.id!);
      await until(
        async () => (await panel(view.id!, 'read')).body.includes('Authenticated V1'),
        'Panel did not select agent',
      );
      await sleep(400);
      assert(
        (await panel(view.id!, 'select', { label: 'Agent type', value: 'auth-agent' })).ok,
        'Authenticated agent list failed',
      );
      await panel(view.id!, 'select', { label: 'Model', value: 'open' });
      assert((await panel(view.id!, 'read')).body.includes('Auth model'), 'Authenticated model menu failed');
      await panel(view.id!, 'key', { key: 'Escape' });
      await panel(view.id!, 'type-send', { text: 'Run authenticated direct task' });
      await until(
        async () => (await panel(view.id!, 'read')).body.includes('fixture.txt'),
        'Direct permission SSE missing',
      );
      assert((await panel(view.id!, 'click', { label: 'Allow' })).ok, 'Cannot approve direct permission');
      await until(
        async () => (await panel(view.id!, 'read')).transcript.includes('V1-AUTH-DONE'),
        'Authenticated direct task failed',
      );
      await panel(view.id!, 'type-send', { text: 'V1-QUESTION' });
      await until(async () => (await panel(view.id!, 'read')).body.includes('Pick several'), 'Direct question missing');
      assert((await panel(view.id!, 'toggle', { label: 'A' })).ok, 'Cannot select single answer');
      assert((await panel(view.id!, 'toggle', { label: 'Other answer' })).ok, 'Cannot select custom answer');
      assert(
        (await panel(view.id!, 'fill', { label: 'Other answer', text: 'custom' })).ok,
        'Cannot enter custom answer',
      );
      assert((await panel(view.id!, 'toggle', { label: 'X' })).ok, 'Cannot select multiple answer');
      assert((await panel(view.id!, 'toggle', { label: 'Y' })).ok, 'Cannot select second multiple answer');
      assert((await panel(view.id!, 'click', { label: 'Send' })).ok, 'Cannot submit question');
      await until(
        async () => !(await panel(view.id!, 'read')).body.includes('Pick several'),
        'Direct question not closed',
      );
      await sleep(600);
      await panel(view.id!, 'type-send', { text: 'V1-QUESTION' });
      await until(async () => (await panel(view.id!, 'read')).body.includes('Pick several'), 'Stop question missing');
      assert((await panel(view.id!, 'click', { label: 'Stop' })).ok, 'Cannot stop question');
      await until(
        async () => !(await panel(view.id!, 'read')).body.includes('Pick several'),
        'Stopped question not withdrawn',
      );
      const chain = buildSubagentTargets(
        await agentsStorage.get(),
        { agentDirectory: '/tmp/v1-auth' },
        await agentKeysStorage.get(),
      );
      const records: SubagentSessionRecord[] = [];
      const progress: ChildDisplay[] = [];
      let asks = 0;
      const deps = {
        conversationId: 'v1-auth-subagent',
        chain,
        timeoutSec: 15,
        autoAllow: false,
        ask: async () => {
          asks++;
          return 'approve' as const;
        },
        report: (value: ChildDisplay) => progress.push(value),
        pageContext: async () => ({ status: 'unavailable' as const, text: 'No page' }),
        readSessions: async () => records,
        writeSession: async (record: SubagentSessionRecord) => {
          const index = records.findIndex(r => r.sessionId === record.sessionId);
          if (index < 0) records.push(record);
          else records[index] = record;
        },
        signal: new AbortController().signal,
      };
      resetProbeCache();
      let questionCount = 0;
      const questionChild = await runSubagent(
        { description: 'Question child', prompt: 'V1-QUESTION' },
        {
          ...deps,
          askQuestion: async () => {
            questionCount++;
            return [['A'], ['X', 'Y']];
          },
        },
      );
      assert(!questionChild.isError && questionCount === 1, 'Subagent question failed');
      const questionStop = new AbortController();
      const stoppedQuestion = await runSubagent(
        { description: 'Stop question child', prompt: 'V1-QUESTION' },
        {
          ...deps,
          signal: questionStop.signal,
          askQuestion: async () => {
            questionStop.abort();
            return 'withdrawn';
          },
        },
      );
      assert(stoppedQuestion.isError, 'Stopped subagent question succeeded');
      records.length = 0;
      const child = await runSubagent({ description: 'Authenticated child', prompt: 'Complete fixture' }, deps);
      assert(!child.isError && child.text.includes('V1-AUTH-DONE'), 'Authenticated subagent failed');
      assert(asks === 1 && records.length === 1, 'Subagent permission or persistence missing');
      for (const phase of ['thinking', 'tool', 'text', 'idle'])
        assert(
          progress.some(item => item.phase === phase),
          `Subagent ${phase} progress missing`,
        );
      for (const [type, text] of [
        ['reasoning', 'V1-AUTH-THINKING'],
        ['text', 'V1-AUTH-DONE'],
      ])
        assert(
          progress.some(item => item.messages.some(message => message.type === type && message.text === text)),
          `Subagent ${type} message missing`,
        );
      assert(
        progress.some(item => item.messages.some(message => message.type === 'tool' && message.tool === 'read')),
        'Subagent tool message missing',
      );
      const resumed = await runSubagent(
        { description: 'Resume child', prompt: 'Continue fixture', sessionID: records[0].sessionId },
        deps,
      );
      assert(!resumed.isError && Number(asks) === 2, 'Authenticated subagent resume failed');
      const stop = new AbortController();
      await runSubagent(
        { description: 'Abort child', prompt: 'Stop fixture' },
        {
          ...deps,
          signal: stop.signal,
          ask: async () => {
            stop.abort();
            return 'decline' as const;
          },
        },
      );
      await chrome.tabs.remove(options.id!);
      tabs.splice(tabs.indexOf(options.id!), 1);
      await chrome.tabs.remove(view.id!);
      tabs.splice(tabs.indexOf(view.id!), 1);
      await seedFixtureModel();
      await settingsStorage.set(s => ({ ...s, defaultAgentId: 'builtin', subagentTimeoutSec: 30 }));
      await scriptReplies([
        { toolCalls: [{ name: 'subagent', input: { description: 'Question child', prompt: 'V1-QUESTION' } }] },
        { text: 'BUILTIN-QUESTION-DONE' },
      ]);
      const builtin = await openPanelTab();
      tabs.push(builtin.id!);
      await panel(builtin.id!, 'type-send', { text: 'Ask the child a question' });
      await until(
        async () => (await panel(builtin.id!, 'read')).body.includes('Pick several'),
        'Builtin child question missing',
      );
      await sleep(31_000);
      assert(
        (await panel(builtin.id!, 'read')).body.includes('Pick several'),
        'Child question timed out while waiting',
      );
      assert((await panel(builtin.id!, 'toggle', { label: 'A' })).ok, 'Cannot select child answer');
      assert((await panel(builtin.id!, 'toggle', { label: 'X' })).ok, 'Cannot select child multiple answer');
      assert((await panel(builtin.id!, 'click', { label: 'Send' })).ok, 'Cannot submit child question');
      await until(
        async () => (await panel(builtin.id!, 'read')).transcript.includes('BUILTIN-QUESTION-DONE'),
        'Builtin child did not finish',
      );
      const builtinRequests = (await (await fetch(`${FIXTURE_ORIGIN}/__llm/requests`)).json()) as Array<{
        messages: Array<{ role: string; content?: unknown }>;
      }>;
      assert(
        builtinRequests.some(r =>
          r.messages.some(m => m.role === 'tool' && JSON.stringify(m.content).includes('V1-AUTH-DONE')),
        ),
        'Builtin parent did not receive the child result',
      );
      await sleep(600);
      await scriptReplies([
        { toolCalls: [{ name: 'subagent', input: { description: 'Stop child', prompt: 'V1-QUESTION' } }] },
      ]);
      await panel(builtin.id!, 'type-send', { text: 'Stop the child question' });
      await until(
        async () => (await panel(builtin.id!, 'read')).body.includes('Pick several'),
        'Builtin stop question missing',
      );
      assert((await panel(builtin.id!, 'click', { label: 'Stop' })).ok, 'Cannot stop builtin child');
      await until(
        async () => !(await panel(builtin.id!, 'read')).body.includes('Pick several'),
        'Builtin stopped question not withdrawn',
      );
      await chrome.tabs.remove(builtin.id!);
      tabs.splice(tabs.indexOf(builtin.id!), 1);
      await saveAgent(
        { id: 'v2-auth-fixture', kind: 'opencode-v2', name: 'Authenticated V2', url: `${baseUrl}/v2` },
        'v2-fixture-password',
      );
      await settingsStorage.set(s => ({ ...s, defaultAgentId: 'v2-auth-fixture' }));
      const v2View = await openPanelTab();
      tabs.push(v2View.id!);
      await until(
        async () => (await panel(v2View.id!, 'read')).body.includes('Authenticated V2'),
        'V2 panel did not load',
      );
      await sleep(300);
      assert(
        (await panel(v2View.id!, 'select', { label: 'Agent type', value: 'v2-auth-agent' })).ok,
        'V2 agent menu lost stored credentials',
      );
      await panel(v2View.id!, 'select', { label: 'Model', value: 'open' });
      assert((await panel(v2View.id!, 'read')).body.includes('V2 auth model'), 'V2 model menu lost stored credentials');
      await chrome.tabs.remove(v2View.id!);
      tabs.splice(tabs.indexOf(v2View.id!), 1);
      await agentsStorage.set([]);
      const welcome = await chrome.tabs.create({ url: chrome.runtime.getURL('/welcome.html'), active: true });
      tabs.push(welcome.id!);
      await waitForLoad(welcome.id!);
      await until(async () => (await page('read')).body?.includes('Next') === true, 'Welcome did not load');
      await page('click', { label: 'Next' });
      await sleep(150);
      assert((await page('click', { label: 'OpenCode V1' })).ok, 'Welcome V1 choice missing');
      await page('fill', { label: 'Agent service address', text: baseUrl });
      await page('fill', { label: 'Project directory', text: '/tmp/v1-auth' });
      await page('fill', { label: 'Service username', text: '用户' });
      await page('fill', { label: 'Service password', text: password });
      await page('click', { label: 'Use this agent' });
      await until(async () => (await agentsStorage.get()).length === 1, 'Welcome authenticated save failed');
      const [welcomed] = await agentsStorage.get();
      assert(resolveAgentPassword(await agentKeysStorage.get(), welcomed) === password, 'Welcome lost credentials');
      const state = (await (await fetch(`${baseUrl}/__state`)).json()) as {
        requests: Array<{ path: string; authenticated: boolean; action?: string; answers?: string[][] }>;
      };
      assert(
        state.requests.some(
          r => r.action === 'reply' && JSON.stringify(r.answers) === JSON.stringify([['custom'], ['X', 'Y']]),
        ),
        'Direct question answers missing',
      );
      assert(
        state.requests.some(
          r => r.action === 'reply' && JSON.stringify(r.answers) === JSON.stringify([['A'], ['X', 'Y']]),
        ),
        'Subagent question answers missing',
      );
      assert(
        state.requests.some(r => r.action === 'reply' && JSON.stringify(r.answers) === JSON.stringify([['A'], ['X']])),
        'Builtin child question answers missing',
      );
      assert(state.requests.filter(r => r.action === 'reject').length >= 3, 'Question stop rejection missing');
      const valid = state.requests.filter(r => r.authenticated);
      for (const path of [
        '/heartbeat',
        '/global/health',
        '/provider',
        '/agent',
        '/event',
        '/permission',
        '/question',
        '/session/status',
      ])
        assert(
          valid.some(r => r.path === path),
          `Authenticated route missing: ${path}`,
        );
      assert(
        valid.some(r => r.path.endsWith('/abort')),
        'Authenticated child abort missing',
      );
      return {
        addEditReload: 'public authenticated add/edit/reload',
        welcome: 'public authenticated onboarding',
        healthImportMenus: true,
        directPermissionSSE: true,
        subagentResumeAbort: true,
        builtinChildQuestionTimeoutStop: true,
        v2CredentialMenus: true,
        modelKeySeparateFromServicePassword: true,
      };
    } finally {
      for (const tab of tabs) await chrome.tabs.remove(tab).catch(() => undefined);
      await chrome.storage.local.set(before);
      const missing = storageKeys.filter(key => !(key in before));
      if (missing.length) await chrome.storage.local.remove(missing);
    }
  },
});
