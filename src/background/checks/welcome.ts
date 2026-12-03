// Onboarding on the internal branch: with no agent, the panel locks and points at the welcome page; the
// welcome page's agent step adds an external V2 agent against the fixture server's mock service (test
// connection, use it, tips, Finish), and the first message from the onboarding state runs end to end.
import { DEFAULT_SETTINGS } from '@src/store/settings';
import { STORAGE_PREFIX } from '../../store/identifiers';
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { panel } from './panel-chat';

export const FIXTURES = 'http://localhost:8787';
const DONE_TOKEN = 'MOCK-V2-NO-ASK-SCRIPTED';

const page = (op: string, extra: Record<string, unknown> = {}) =>
  chrome.runtime.sendMessage({ nbTest: 'options', op, ...extra }) as Promise<{
    ok: boolean;
    body?: string;
    disabled?: string[];
  }>;

async function bodyWith(text: string, timeoutMs = 8000): Promise<string> {
  const end = Date.now() + timeoutMs;
  let body = '';
  while (Date.now() < end) {
    body = (await page('read')).body ?? '';
    if (body.includes(text)) return body;
    await sleep(150);
  }
  throw new Error(`"${text}" did not appear: ${body.slice(-600)}`);
}

defineCheck({
  name: 'welcome',
  title: 'Onboarding',
  description:
    'The panel locks without an agent and points at the welcome page; the welcome page adds an external V2 agent against the mock service, marks onboarding done, and the first message runs.',
  async run() {
    const mock = (await (await fetch(`${FIXTURES}/__v2mock/info`)).json()) as { url?: string };
    if (!mock.url) throw new Error(`the mock V2 service is not reachable: ${JSON.stringify(mock)}`);
    await fetch(`${FIXTURES}/__v2mock/reset`, { method: 'POST' });
    // The run adds an agent and flips settings; later checks in the same batch must not inherit that state.
    const storageKeys = ['agents', 'settings', 'providers'].map(key => `${STORAGE_PREFIX}.${key}`);
    const before = await chrome.storage.local.get(storageKeys);
    await chrome.storage.local.set({ [storageKeys[0]]: [], [storageKeys[2]]: [], [storageKeys[1]]: DEFAULT_SETTINGS });

    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    const view = await chrome.tabs.create({
      url: chrome.runtime.getURL(`/sidepanel.html#tab=${tab.id}`),
      active: true,
    });
    await waitForLoad(view.id!);
    await sleep(600);
    const readinessRead = await panel(tab.id!, 'read');
    const readiness = readinessRead.body;
    // With no agent, nothing can be typed or attached.
    const locked = readinessRead.inputDisabled === true && (readinessRead.disabled ?? []).includes('Add');
    const readinessImage = await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' });
    // The card's button opens Settings → Providers, not the welcome page, which opens only on install.
    await panel(tab.id!, 'click', { label: 'Choose a model' });
    await sleep(400);
    const opened = await chrome.tabs.query({ url: chrome.runtime.getURL('/options.html*') });
    const settingsOpened = opened.some(t => t.url?.endsWith('/options.html#providers'));
    for (const t of opened) await chrome.tabs.remove(t.id!);
    await chrome.tabs.remove(view.id!);
    await chrome.tabs.remove(tab.id!);

    const welcome = await chrome.tabs.create({ url: chrome.runtime.getURL('/welcome.html'), active: true });
    await waitForLoad(welcome.id!);
    try {
      const first = await bodyWith(`Welcome to BrowserAgent`);
      const coachMark = first.includes(`Pin BrowserAgent to the toolbar`);
      const welcomeImage = await chrome.tabs.captureVisibleTab(welcome.windowId, { format: 'png' });
      await page('click', { label: 'Next' });
      const agentForm = await bodyWith('Agent service address');
      if (!agentForm.includes('Service password')) throw new Error('Welcome service credential controls are missing');

      await page('fill', { label: 'Agent service address', text: mock.url! });
      await page('fill', { label: 'Project directory', text: '/tmp/nanobrowser-welcome' });
      await page('click', { label: 'Use this agent' });
      const added = await bodyWith('Agent added — it will answer your runs');
      const offWhenAdded = (await page('read')).disabled ?? [];
      const nextEnabled = !offWhenAdded.includes('Next');
      await sleep(600);
      const welcomeImage2 = await chrome.tabs.captureVisibleTab(welcome.windowId, { format: 'png' });
      await page('click', { label: 'Next' });
      const tips = await bodyWith('Start with sites you know');
      await sleep(600);
      const tipsImage = await chrome.tabs.captureVisibleTab(welcome.windowId, { format: 'png' });
      await page('click', { label: 'Open the panel' });
      await sleep(600);
      const onboarded = (
        (await chrome.storage.local.get(`${STORAGE_PREFIX}.settings`))[
          `${STORAGE_PREFIX}.settings`
        ] as typeof DEFAULT_SETTINGS
      ).onboarded;
      // A side panel needs a tab of its own; open a fresh one for the first message.
      const panelTab = await chrome.tabs.create({ url: chrome.runtime.getURL('/sidepanel.html'), active: true });
      await waitForLoad(panelTab.id!);
      await sleep(600);
      const stored = await chrome.storage.local.get([`${STORAGE_PREFIX}.agents`, `${STORAGE_PREFIX}.settings`]);
      const agents = (stored[`${STORAGE_PREFIX}.agents`] ?? []) as Array<{ id: string; kind: string; url: string }>;
      const settings = stored[`${STORAGE_PREFIX}.settings`] as typeof DEFAULT_SETTINGS;

      // The first message from the onboarding state runs on the added agent and lands in the transcript.
      await panel(panelTab.id!, 'type-send', { text: 'Say the mock service is alive.' });
      const end = Date.now() + 45_000;
      let transcript = '';
      for (;;) {
        transcript = (await panel(panelTab.id!, 'read')).transcript;
        if (transcript.includes(DONE_TOKEN)) break;
        if (Date.now() > end) throw new Error(`the first run never finished: ${transcript.slice(-400)}`);
        await sleep(1000);
      }

      const report = {
        settingsOpened,
        locked,
        readinessSaid:
          readiness.includes('Connect a model first') &&
          readiness.includes(`BrowserAgent needs a brain to chat.`),
        coachMark,
        added,
        nextEnabled,
        agentSaved: agents.length === 1 && agents[0].kind === 'opencode-v2' && agents[0].url === mock.url,
        defaultSet: settings.defaultAgentId === agents[0]?.id,
        tipsShown: tips.includes('Use a separate profile') && tips.includes('Skip risky tasks'),
        featuresRow: tips.includes('Additional browser permissions') && !/\nAllow\n/.test(tips),
        onboarded,
        ranFromOnboarding: transcript.includes(DONE_TOKEN),
        welcomeImage,
        welcomeImage2,
        tipsImage,
        readinessImage,
      };
      if (Object.values(report).includes(false)) {
        throw new Error(
          JSON.stringify({
            ...report,
            welcomeImage: undefined,
            welcomeImage2: undefined,
            tipsImage: undefined,
            readinessImage: undefined,
            transcript: transcript.slice(-400),
          }),
        );
      }
      return {
        readinessSaid: report.readinessSaid,
        coachMark,
        onboarded,
        transcript: transcript.slice(-160),
      };
    } finally {
      // Keys absent from the snapshot must be removed, not skipped: a set with only present keys would leave the
      // agent this run added in place, and later checks in the batch would inherit it.
      const missing = storageKeys.filter(key => !(key in before));
      await chrome.storage.local.set(before).catch(() => undefined);
      if (missing.length) await chrome.storage.local.remove(missing).catch(() => undefined);
      const open = await chrome.tabs.query({ url: chrome.runtime.getURL('/*') });
      for (const t of open) await chrome.tabs.remove(t.id!).catch(() => undefined);
      await chrome.tabs.remove(tab.id!).catch(() => undefined);
      await fetch(`${FIXTURES}/__v2mock/reset`, { method: 'POST' }).catch(() => undefined);
    }
  },
});
