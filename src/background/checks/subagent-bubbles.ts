import { defineCheck } from './registry';
import { assert, sleep } from './helpers';
import { openPanelTab, panel, reopenPanel, scriptReplies, seedFixtureModel } from './panel-chat';
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { t } from '@src/ui/i18n';

defineCheck({
  name: 'subagent-bubbles',
  title: 'Built-in delegation child bubbles',
  description: 'Checks child task and streamed assistant bubbles during and after delegation.',
  async run() {
    const keys = ['agent.agents', 'agent.settings', 'agent.providers'];
    const before = await chrome.storage.local.get(keys);
    const info = (await (await fetch(`${FIXTURE_ORIGIN}/__v2mock/info`)).json()) as { url: string };
    await fetch(`${FIXTURE_ORIGIN}/__v2mock/reset`, { method: 'POST' });
    await fetch(`${info.url}/__bubble-init`, { method: 'POST' });
    await seedFixtureModel();
    const settings = (await chrome.storage.local.get('agent.settings'))['agent.settings'] as object;
    await chrome.storage.local.set({
      'agent.agents': [
        { id: 'bubble-v2', kind: 'opencode-v2', name: 'Bubble V2', url: info.url, directory: '/tmp/bubble' },
      ],
      'agent.settings': { ...settings, uiLanguage: 'en', defaultAgentId: 'builtin', agentDirectory: '/tmp/bubble' },
    });
    await scriptReplies([
      {
        toolInputDelayMs: 1500,
        toolCalls: [
          { name: 'subagent', input: { action: 'run', description: 'Bubble task', prompt: 'BUBBLE-CHILD-TASK' } },
        ],
      },
      { text: 'BUBBLE-PARENT-DONE' },
    ]);
    const tab = await openPanelTab();
    try {
      await panel(tab.id!, 'type-send', { text: 'Delegate the bubble task.' });
      const wait = async (predicate: (read: Awaited<ReturnType<typeof panel>>) => boolean) => {
        const end = Date.now() + 20_000;
        let read = await panel(tab.id!, 'read');
        while (!predicate(read) && Date.now() < end) {
          await sleep(150);
          read = await panel(tab.id!, 'read');
        }
        assert(predicate(read), `Panel did not reach expected state: ${JSON.stringify(read)}`);
        return read;
      };
      const early = await wait(r => !!r.childHeaders?.length);
      assert(early.childHeaders?.[0]?.includes(t('activity.childPreparing')), 'Early card must say preparing');
      assert(!early.childMessages?.length, 'Child body must default collapsed');
      const beforeInit = (await (await fetch(`${FIXTURE_ORIGIN}/__v2mock/state`)).json()) as {
        sessions: unknown[];
        prompts: unknown[];
      };
      assert(
        beforeInit.sessions.length === 0 && beforeInit.prompts.length === 0,
        'Early card arrived after child execution',
      );
      assert((await panel(tab.id!, 'toggle-child-row')).ok, 'Cannot expand collapsed child row');
      const live = await wait(
        r => !!r.childMessages?.some(m => m.role === 'assistant' && m.text.includes('BUBBLE-FIRST')),
      );
      assert(
        live.childMessages?.some(m => m.role === 'user' && m.text.includes('BUBBLE-CHILD-TASK')),
        'Child task bubble missing',
      );
      assert(live.childMetrics?.[0]?.startsWith('1 toolcalls · '), 'Live count must deduplicate tool events');
      assert(
        live.childReasoning?.[0]?.open === false && live.childReasoning[0].text.includes('BUBBLE-REASONING-COMPLETE'),
        'Reasoning must be retained and collapsed',
      );
      assert(
        live.childTools?.length === 1 &&
          live.childTools[0].status === 'running' &&
          live.childTools[0].text.includes('read'),
        'Running tool lifecycle row missing',
      );
      await panel(tab.id!, 'toggle-child-reasoning');
      assert(
        (await panel(tab.id!, 'read')).transcript.includes('BUBBLE-REASONING-COMPLETE'),
        'Reasoning expansion did not show content',
      );
      assert(
        live.childHeaders?.[0] ===
          `SubAgent · ${t('act.running')} · OpenCode V2 · ${live.childMetrics?.[0]}`,
        'Live header order or engine label is wrong',
      );
      const { childLayout: narrow } = await panel(tab.id!, 'layout', { childWidth: 240 });
      assert(
        narrow && narrow.scrollWidth <= narrow.width && narrow.height > 20 && narrow.capsule,
        'Narrow header must wrap without overflow and retain the status capsule',
      );
      await sleep(1_200);
      const ticked = await panel(tab.id!, 'read');
      assert(ticked.childMetrics?.[0] !== live.childMetrics?.[0], 'Child elapsed timer did not advance');
      const state = (await (await fetch(`${FIXTURE_ORIGIN}/__v2mock/state`)).json()) as { finished: unknown[] };
      assert(
        state.finished.length === 0 && !live.transcript.includes('BUBBLE-PARENT-DONE'),
        'Delegation finished before live assertion',
      );
      assert((await panel(tab.id!, 'toggle-child-row')).ok, 'Cannot collapse child row');
      const collapsed = await panel(tab.id!, 'read');
      assert(
        !collapsed.childMessages?.length && !!collapsed.childHeaders?.length,
        'Collapse must hide body and retain header',
      );
      await panel(tab.id!, 'toggle-child-row');
      const expanded = await panel(tab.id!, 'read');
      assert(
        !expanded.transcript.includes('"prompt"') && !expanded.transcript.includes('"action"'),
        'Raw arguments visible',
      );
      await fetch(`${info.url}/__bubble-release`, { method: 'POST' });
      const updated = await wait(
        r =>
          !!r.childMessages
            ?.filter(m => m.role === 'assistant')
            .map(m => m.text)
            .join(' ')
            .includes('BUBBLE-SECOND'),
      );
      const stillRunning = (await (await fetch(`${FIXTURE_ORIGIN}/__v2mock/state`)).json()) as { finished: unknown[] };
      assert(updated.childMetrics?.[0]?.startsWith('2 toolcalls · '), 'Live count did not update');
      assert(
        updated.childTools?.length === 2 &&
          updated.childTools[0].status === 'done' &&
          updated.childTools[1].status === 'running',
        'Tool success/running lifecycle missing',
      );
      assert(
        stillRunning.finished.length === 0 && !updated.transcript.includes('BUBBLE-PARENT-DONE'),
        'Update was not observed before completion',
      );
      await fetch(`${info.url}/__bubble-release`, { method: 'POST' });
      const done = await wait(r => r.transcript.includes('BUBBLE-PARENT-DONE'));
      assert(done.childMetrics?.[0]?.startsWith('2 toolcalls · '), 'Final count missing');
      assert(done.childTools?.[1]?.status === 'failed', 'Failed child tool lifecycle missing');
      assert(!done.transcript.includes('BUBBLE-RAW-'), 'Raw child tool arguments/output leaked');
      assert(
        done.childHeaders?.[0] === `SubAgent · ${t('act.done')} · OpenCode V2 · ${done.childMetrics?.[0]}`,
        'Final header missing completed capsule or actual engine',
      );
      await sleep(1_200);
      assert((await panel(tab.id!, 'read')).childMetrics?.[0] === done.childMetrics?.[0], 'Final timer did not freeze');
      await reopenPanel(tab.id!);
      const reopened = await wait(r => !!r.childMetrics?.length);
      assert(reopened.childMetrics?.[0] === done.childMetrics?.[0], 'Final metrics changed on reopen');
      assert(
        reopened.childHeaders?.[0] === done.childHeaders?.[0],
        'Persisted child target or header changed on reopen',
      );
      assert(!reopened.childMessages?.length, 'Reopened card must default collapsed');
      await panel(tab.id!, 'toggle-child-row');
      const restored = await panel(tab.id!, 'read');
      assert(
        restored.childTools?.[0]?.status === 'done' &&
          restored.childTools?.[1]?.status === 'failed' &&
          restored.childReasoning?.[0]?.open === false,
        'Structured child rows were not persisted',
      );
      assert(
        done.childMessages
          ?.filter(m => m.role === 'assistant')
          .map(m => m.text)
          .join(' ')
          .includes('BUBBLE-SECOND'),
        'Updated child bubble missing',
      );
      assert(
        !done.transcript.includes('[子会话]') && !done.transcript.includes('"prompt"'),
        'Raw result or arguments visible',
      );
      await fetch(`${info.url}/__bubble-init-fail`, { method: 'POST' });
      await chrome.storage.local.set({
        'agent.agents': [
          {
            id: 'bubble-fail-v2',
            kind: 'opencode-v2',
            name: 'Bubble failure V2',
            url: info.url,
            directory: '/tmp/bubble',
          },
        ],
      });
      await scriptReplies([
        {
          toolInputDelayMs: 1000,
          toolCalls: [
            { name: 'subagent', input: { action: 'run', prompt: 'Fail startup', description: 'Failure task' } },
          ],
        },
        { text: 'BUBBLE-FAILURE-PARENT-DONE' },
      ]);
      await panel(tab.id!, 'type-send', { text: 'Delegate the failure task.' });
      const failure = await wait(r => r.transcript.includes('BUBBLE-FAILURE-PARENT-DONE'));
      assert(
        failure.childHeaders?.length === 2 && failure.childHeaders[1].includes(t('act.failed')),
        `Startup failure left a spinner or duplicate card: ${JSON.stringify(failure)}`,
      );
      assert((await panel(tab.id!, 'toggle-child-row', { index: 1 })).ok, 'Cannot open failed card');
      const failedExpanded = await panel(tab.id!, 'read');
      assert(
        failedExpanded.transcript.includes('error:') && !failedExpanded.transcript.includes('"prompt"'),
        'Startup failure not visible inside card',
      );
      return {
        liveTask: true,
        liveAssistant: true,
        updatedAssistant: true,
        rawArgumentsAndResultHidden: true,
        deduplicatedCount: true,
        liveTimer: true,
        finalTimerFrozen: true,
        reopenedMetrics: true,
        brandedHeader: true,
        narrowHeaderWrap: true,
        earlyPreparing: true,
        realToggle: true,
        structuredReasoning: true,
        toolLifecycle: true,
        startupFailure: true,
      };
    } finally {
      await fetch(`${info.url}/__bubble-release`, { method: 'POST' }).catch(() => undefined);
      await chrome.tabs.remove(tab.id!).catch(() => undefined);
      await chrome.storage.local.set(before);
      const missing = keys.filter(key => !(key in before));
      if (missing.length) await chrome.storage.local.remove(missing);
    }
  },
});
