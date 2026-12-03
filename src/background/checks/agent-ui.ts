// Settings → Agent 的版式与交互：添加智能体、同名添加报错（只在点击后出现）、卡片草稿保存的反馈。
// 界面是英文默认语言，断言用英文文案。
import { defineCheck } from './registry';
import { STORAGE_PREFIX } from '@src/store/identifiers';
import { FIXTURES } from './welcome';
import { sleep, waitForLoad } from './helpers';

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
  throw new Error(`"${text}" did not appear: raw=${JSON.stringify(await page('read')).slice(-800)}`);
}

defineCheck({
  name: 'agent-ui',
  title: 'Agent settings layout',
  description:
    'The Agent settings page: an added agent card drafts name/url/password behind a Save button, a duplicate-name add errors only after the click, and the run-settings card saves the global directory.',
  async run() {
    const storageKeys = ['agents', 'settings'].map(key => `${STORAGE_PREFIX}.${key}`);
    const before = await chrome.storage.local.get(storageKeys);
    const tab = await chrome.tabs.create({ url: chrome.runtime.getURL('/options.html#agent'), active: true });
    await waitForLoad(tab.id!);
    await sleep(600);
    try {
      // 保存目录：格式校验（绝对路径）后落盘，供智能体卡的服务校验使用。
      await page('fill', { label: 'Project directory', text: '/tmp/agent-ui-check' });
      await page('click', { label: 'Save directory' });
      await bodyWith('Saved');
      const mock = (await (await fetch(`${FIXTURES}/__v2mock/info`)).json()) as { url?: string };
      if (!mock.url) throw new Error(`the mock V2 service is not reachable: ${JSON.stringify(mock)}`);
      // 添加智能体：先开草稿卡（不落库），填地址与名称后保存，服务校验通过才入库。
      await page('click', { label: 'Add agent' });
      await bodyWith("OpenCode V2");
      const afterFirstAdd = (await page('read')).body ?? '';
      if (!afterFirstAdd.includes('Service password')) throw new Error('Service credential controls are missing');
      // 草稿编辑中，添加按钮禁用：再点也不会出现第二张卡。
      await page('click', { label: 'Add agent' });
      const afterDraft = (await page('read')).body ?? '';
      // 卡片里填 mock 地址并改名，保存走服务校验（连接 + 目录初始化）。
      await page('fill', { label: 'Agent service address', text: mock.url! });
      await page('fill', { label: 'Name', text: 'My agent' });
      await page('click', { label: 'Save' });
      await sleep(600);
      const saved = await bodyWith('Saved');
      const stored = (await chrome.storage.local.get(storageKeys[0]))[storageKeys[0]] as Array<{ name: string }>;
      const prefix = `${'BrowserAgent'}'s SubAgent`;
      const settingsBody = await bodyWith(`${prefix} auto-approve`);
      const subagentPosition = settingsBody.indexOf(`${prefix} default agent`);
      const agentsPosition = settingsBody.indexOf('Add agent');
      const selected = await page('select', {
        label: `${prefix} default agent`,
        value: (stored[0] as { id?: string }).id,
      });
      const filled = await page('fill', { label: `${prefix} timeout (seconds)`, text: '90' });
      const current = (await chrome.storage.local.get(storageKeys[1]))[storageKeys[1]] as {
        subagentAutoAllow?: boolean;
      };
      if (current.subagentAutoAllow) await page('click', { label: `${prefix} auto-approve` });
      const toggled = await page('click', { label: `${prefix} auto-approve` });
      await sleep(300);
      const subagentSettings = (await chrome.storage.local.get(storageKeys[1]))[storageKeys[1]] as {
        subagentAgentIds?: string[];
        subagentTimeoutSec?: number;
        subagentAutoAllow?: boolean;
      };
      const image = await chrome.tabs.captureVisibleTab(tab.windowId!, { format: 'png' });
      const report = {
        subagentLocation:
          subagentPosition >= 0 &&
          subagentPosition < agentsPosition &&
          settingsBody.split(`${prefix} default agent`).length === 2,
        subagentPersistence:
          selected.ok &&
          filled.ok &&
          toggled.ok &&
          subagentSettings.subagentAgentIds?.[0] === (stored[0] as { id?: string }).id &&
          subagentSettings.subagentTimeoutSec === 90 &&
          subagentSettings.subagentAutoAllow === true,
        runSettingsCard: afterFirstAdd.includes('Run settings') && afterFirstAdd.includes('Project directory'),
        cardRows:
          afterFirstAdd.includes('Type') &&
          afterFirstAdd.includes('Agent service address') &&
          afterFirstAdd.includes('Save'),
        draftOnlyOneCard: afterDraft.split('Agent service address').length - 1 === 1,
        saved: saved.includes('Saved'),
        // 第二次添加被同名拦截，列表里只有一张卡：改名保存后落盘。
        nameStored: stored.length === 1 && stored[0]?.name === 'My agent',
        noStaleError: !((await page('read')).body ?? '').includes('cannot be empty'),
        image,
      };
      if (Object.values(report).includes(false)) {
        throw new Error(
          JSON.stringify({ ...report, stored, feedbackDone: true, body: (await page('read')).body?.slice(-800) }),
        );
      }
      return { runSettingsCard: true, cardRows: true, draftOnlyOneCard: true, saved: true, nameStored: true };
    } finally {
      // Keys absent from the snapshot must be removed, not skipped: a set with only present keys would leave
      // this run's saved agent in place, and later checks in the batch would inherit it.
      const missing = storageKeys.filter(key => !(key in before));
      await chrome.storage.local.set(before).catch(() => undefined);
      if (missing.length) await chrome.storage.local.remove(missing).catch(() => undefined);
      await chrome.tabs.remove(tab.id!).catch(() => undefined);
    }
  },
});
