import { defineCheck } from './registry';
import { assert, sleep, waitForLoad } from './helpers';
import { panel } from './panel-chat';
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { createConversation, deleteConversation, updateConversation } from '@src/store/conversations';

defineCheck({
  name: 'agent-kind-menu',
  title: 'Agent type menu keyboard and narrow layout',
  description: 'Opens the agent type menu, selects with real keyboard input, restores focus, and fits a narrow panel.',
  async run() {
    const keys = ['agent.agents', 'agent.settings'];
    const before = await chrome.storage.local.get(keys);
    const info = (await (await fetch(`${FIXTURE_ORIGIN}/__v2mock/info`)).json()) as { url?: string };
    assert(!!info.url, 'The fixture agent service is unavailable');
    const agentId = 'agent-kind-menu-fixture';
    await chrome.storage.local.set({
      'agent.agents': [
        { id: agentId, kind: 'opencode-v2', name: 'Menu fixture', url: info.url, directory: '/tmp/agent-kind-menu' },
      ],
      'agent.settings': {
        ...(before['agent.settings'] as Record<string, unknown> | undefined),
        uiLanguage: 'en',
        agentDirectory: '/tmp/agent-kind-menu',
        defaultAgentId: agentId,
      },
    });
    let tab: chrome.tabs.Tab | undefined;
    let windowId: number | undefined;
    let attached = false;
    let conversationId: string | undefined;
    try {
      const title = 'Agent type menu regression';
      const conversation = await createConversation({ mode: 'ask', title });
      conversationId = conversation.id;
      await updateConversation(conversation.id, { agentId, externalAgentKind: 'build' });
      const win = await chrome.windows.create({
        url: chrome.runtime.getURL('/sidepanel.html'),
        width: 500,
        height: 1000,
        focused: true,
      });
      assert(win?.id !== undefined, 'The regression panel window did not open');
      windowId = win.id;
      await chrome.windows.update(win.id!, { width: 500, height: 1000 });
      tab = win.tabs![0];
      await waitForLoad(tab.id!);
      await sleep(600);
      assert((await panel(tab.id!, 'click', { label: 'History' })).ok, 'History button is missing');
      const historyEnd = Date.now() + 8000;
      while (!(await panel(tab.id!, 'click', { label: title })).ok) {
        assert(Date.now() < historyEnd, 'The seeded conversation did not appear in history');
        await sleep(100);
      }
      await sleep(300);
      const target = { tabId: tab.id! };
      await chrome.debugger.attach(target, '1.3');
      attached = true;
      const evaluate = async <T>(expression: string): Promise<T> => {
        const response = (await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        })) as { result: { value: T }; exceptionDetails?: unknown };
        assert(!response.exceptionDetails, JSON.stringify(response.exceptionDetails));
        return response.result.value;
      };
      const press = async (key: string, code: string, windowsVirtualKeyCode: number) => {
        await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
          type: 'keyDown',
          key,
          code,
          windowsVirtualKeyCode,
          ...(key === 'Enter' ? { text: '\r' } : key === ' ' ? { text: ' ' } : {}),
        });
        await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key,
          code,
          windowsVirtualKeyCode,
        });
        await sleep(100);
      };
      const state = () =>
        evaluate<{
          expanded: boolean;
          value: string;
          focused: string;
          triggerFocused: boolean;
          items: string[];
          checked: string[];
          box: null | {
            left: number;
            right: number;
            top: number;
            bottom: number;
            triggerTop: number;
            triggerLeft: number;
            triggerRight: number;
          };
          width: number;
          height: number;
          scrollWidth: number;
        }>(`(() => {
        const trigger = document.querySelector('button[data-label="Agent type"]');
        const menu = document.querySelector('[role="menu"][aria-label="Agent type"]');
        const r = menu?.getBoundingClientRect();
        const t = trigger?.getBoundingClientRect();
        return {
          expanded: trigger?.getAttribute('aria-expanded') === 'true',
          value: trigger?.dataset.value ?? '',
          focused: document.activeElement?.getAttribute('data-value') ?? '',
          triggerFocused: document.activeElement === trigger,
          items: [...(menu?.querySelectorAll('[role="menuitemradio"]') ?? [])].map(i => i.dataset.value),
          checked: [...(menu?.querySelectorAll('[aria-checked="true"]') ?? [])].map(i => i.dataset.value),
          box: r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, triggerTop: t.top, triggerLeft: t.left, triggerRight: t.right } : null,
          width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth,
        };
      })()`);
      const end = Date.now() + 8000;
      while ((await state()).value !== 'build') {
        assert(Date.now() < end, `Agent type trigger did not appear: ${JSON.stringify(await state())}`);
        await sleep(100);
      }
      await evaluate(`document.querySelector('button[data-label="Agent type"]').click()`);
      await sleep(100);
      const opened = await state();
      assert(
        opened.expanded && opened.focused === 'build',
        `Opening did not focus the selection: ${JSON.stringify(opened)}`,
      );
      assert(
        opened.items.join(',') === 'build,plan,regression-custom-agent-with-a-long-name',
        `Missing service agent types: ${JSON.stringify(opened)}`,
      );
      await press('Escape', 'Escape', 27);
      assert(
        (await state()).triggerFocused && !(await state()).expanded,
        'Escape did not close and restore trigger focus',
      );
      await press('Enter', 'Enter', 13);
      assert((await state()).expanded, 'Enter did not open the focused trigger');
      await press('ArrowUp', 'ArrowUp', 38);
      assert((await state()).focused === opened.items[2], 'ArrowUp did not wrap to the last item');
      await press('ArrowDown', 'ArrowDown', 40);
      assert((await state()).focused === 'build', 'ArrowDown did not wrap to the first item');
      await press('ArrowDown', 'ArrowDown', 40);
      assert((await state()).focused === 'plan', 'ArrowDown did not focus plan');
      await press('Enter', 'Enter', 13);
      const selected = await state();
      assert(
        selected.value === 'plan' && !selected.expanded && selected.triggerFocused,
        `Keyboard selection failed: ${JSON.stringify(selected)}`,
      );
      await press(' ', 'Space', 32);
      assert(
        (await state()).expanded && (await state()).checked.join(',') === 'plan',
        'Space did not reopen the selected agent type',
      );
      await press('Escape', 'Escape', 27);
      const wide = (await chrome.tabs.get(tab.id!)).width ?? 1280;
      await chrome.tabs.setZoom(tab.id!, Math.max(1, wide / 200));
      await sleep(300);
      await press('Enter', 'Enter', 13);
      const narrow = await state();
      const box = narrow.box;
      assert(
        narrow.width <= 210 && narrow.scrollWidth <= narrow.width + 1,
        `Panel did not reflow: ${JSON.stringify(narrow)}`,
      );
      assert(
        !!box && box.left >= 0 && box.right <= narrow.width && box.top >= 0 && box.bottom <= narrow.height,
        `Agent type menu escaped the narrow viewport: ${JSON.stringify(narrow)}`,
      );
      assert(
        box!.bottom <= box!.triggerTop && box!.left < box!.triggerRight && box!.right > box!.triggerLeft,
        `Menu is not anchored above its trigger: ${JSON.stringify(narrow)}`,
      );
      await press('ArrowDown', 'ArrowDown', 40);
      await press('Enter', 'Enter', 13);
      assert((await state()).value === opened.items[2], 'Narrow-panel keyboard selection failed');
      return {
        opening: true,
        keyboardSelection: true,
        focusRestored: true,
        keyboardWrap: true,
        customAgent: true,
        narrowFits: true,
        narrowWidth: narrow.width,
      };
    } finally {
      if (attached && tab?.id) await chrome.debugger.detach({ tabId: tab.id }).catch(() => undefined);
      if (windowId) await chrome.windows.remove(windowId).catch(() => undefined);
      if (conversationId) await deleteConversation(conversationId);
      await chrome.storage.local.set(before);
      const missing = keys.filter(key => !(key in before));
      if (missing.length) await chrome.storage.local.remove(missing);
    }
  },
});
