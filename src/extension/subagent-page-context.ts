import type { LayerPort } from '@src/agent/ports';
import { cutText } from '@src/browser-control';

export interface SubagentPageContext {
  text: string;
  status: 'available' | 'partial' | 'unavailable';
  tabId?: number;
  revision?: number;
}

export async function captureSubagentPage(layer: LayerPort, signal: AbortSignal): Promise<SubagentPageContext> {
  signal.throwIfAborted();
  const tabs = await layer.tabs();
  signal.throwIfAborted();
  const tabId = tabs.activeTabId;
  if (tabId === null || !tabs.tabs.some(tab => tab.tabId === tabId)) {
    return {
      status: 'unavailable',
      text: 'No active shared page is available. Ask the main agent for page information if needed.',
    };
  }
  const result = await layer.call('snapshot', { tabId, mode: 'all', window: 'page' }, signal);
  signal.throwIfAborted();
  if (!result.ok) return { status: 'unavailable', tabId, text: result.text };
  const data = result.data as { status?: string } | undefined;
  const truncated = result.text.length > 16_000;
  return {
    tabId,
    ...(result.page ? { revision: result.page.rev } : {}),
    status: truncated || data?.status === 'partial' ? 'partial' : 'available',
    text: cutText(
      result.text,
      16_000,
      '[truncated: page reference budget reached; request a focused observation from the main agent]',
    ),
  };
}
