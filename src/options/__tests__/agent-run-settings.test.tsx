import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AgentSection } from '../AgentSection';
import { agentsStorage, settingsStorage } from '@src/store/settings';
import en from '@src/ui/locales/en.json';
import zhCN from '@src/ui/locales/zh_CN.json';
import zhTW from '@src/ui/locales/zh_TW.json';
import { setLanguage, t } from '@src/ui/i18n';

const state = vi.hoisted(() => ({ external: true, ids: ['a'] }));
vi.mock('@src/ui/hooks', () => ({
  useStorage: (storage: unknown, fallback: unknown) => {
    if (storage === agentsStorage)
      return state.external ? [{ id: 'a', kind: 'opencode-v2', name: 'External', url: '' }] : [];
    if (storage === settingsStorage)
      return { subagentAgentIds: state.ids, subagentTimeoutSec: 90, subagentAutoAllow: true };
    return fallback;
  },
}));
vi.mock('@src/ui/agent-health', () => ({ useAgentHealth: () => ({ health: {}, refresh: () => undefined }) }));

describe('subagent run settings', () => {
  it('renders persisted controls once inside Run settings when an external agent exists', () => {
    state.external = true;
    const html = renderToStaticMarkup(<AgentSection />);
    const runCard = html.split('<section').find(section => section.includes('Run settings'))!;
    for (const label of ['default agent', 'timeout (seconds)', 'auto-approve'].map(
      label => `BrowserAgent&#x27;s SubAgent ${label}`,
    )) {
      expect(runCard).toContain(label);
      expect(html.match(new RegExp(`aria-label="${label.replace(/[()]/g, '\\$&')}"`, 'g'))).toHaveLength(1);
    }
    expect(runCard).toContain('value="90"');
    expect(runCard).toContain('aria-checked="true"');
    expect(runCard).toContain('value="a" selected');
  });

  it('hides subagent controls without an external agent', () => {
    state.external = false;
    const html = renderToStaticMarkup(<AgentSection />);
    expect(html).not.toContain('SubAgent auto-approve');
  });

  it('displays an available saved fallback if the first agent was removed', () => {
    state.external = true;
    state.ids = ['removed', 'a'];
    const html = renderToStaticMarkup(<AgentSection />);
    expect(html).toContain('value="a" selected');
    state.ids = ['a'];
  });

  it.each([
    [en, /BrowserAgent's SubAgent/, /once/i],
    [zhCN, /BrowserAgent 的 SubAgent/, /单次/],
    [zhTW, /BrowserAgent 的 SubAgent/, /單次/],
  ])('uses branded SubAgent and one-time approval terminology', (catalogue, subagent, once) => {
    for (const key of [
      'settings.task.defaultAgent',
      'settings.task.defaultHint',
      'settings.task.timeout',
      'settings.task.autoAllow',
      'settings.task.autoAllowHint',
    ] as const) {
      expect(catalogue[key]).toMatch(subagent);
      expect(catalogue[key]).not.toMatch(/\btask\b/i);
    }
    expect(catalogue['settings.task.autoAllowHint']).toMatch(once);
    expect(catalogue['settings.task.autoAllowHint']).not.toMatch(/always/i);
  });

  it('resolves the builtin brand in each language at runtime', async () => {
    try {
      for (const language of ['en', 'zh_CN', 'zh_TW']) {
        await setLanguage(language);
        expect(t('settings.task.defaultAgent')).toContain('BrowserAgent');
        expect(t('settings.task.defaultAgent')).toContain('SubAgent');
      }
    } finally {
      await setLanguage('en');
    }
  });
});
