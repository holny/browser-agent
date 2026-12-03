import { describe, expect, it, vi } from 'vitest';
import type { LayerPort } from '@src/agent/ports';
import { captureSubagentPage } from '../subagent-page-context';

function layer(overrides: Partial<LayerPort> = {}): LayerPort {
  return {
    tabs: async () => ({
      tabs: [{ tabId: 4, active: true, title: 'Form', url: 'https://example.test' }],
      activeTabId: 4,
    }),
    call: vi.fn(async () => ({
      ok: true,
      page: { tabId: 4, rev: 8, url: 'https://example.test', title: 'Form', changed: 'full' as const },
      text: 'snapshot · tab 4 · rev 8\n<<<page-content ab12 site=example.test>>>\nheading "Order"\n[a1] textbox "Quantity" value="2"\n[a2] textbox "Password" [redacted]\n[a3] button "Submit"\n<<<end-page-content ab12>>>',
      data: { status: 'complete', notices: [] },
    })),
    wrap: text => text,
    tabInfo: () => ({ rev: 8, pending: [] }),
    ...overrides,
  };
}

describe('captureSubagentPage', () => {
  it('uses the shared layer snapshot, including semantic layout, refs and masked values', async () => {
    const port = layer();
    const signal = new AbortController().signal;
    const result = await captureSubagentPage(port, signal);
    expect(port.call).toHaveBeenCalledExactlyOnceWith('snapshot', { tabId: 4, mode: 'all', window: 'page' }, signal);
    expect(result).toMatchObject({ tabId: 4, revision: 8, status: 'available' });
    expect(result.text).toContain('[a1]');
    expect(result.text).toContain('value="2"');
    expect(result.text).toContain('[redacted]');
    expect(result.text).toContain('rev 8');
  });

  it('does not capture an unrelated tab when no shared tab is active', async () => {
    const port = layer({ tabs: async () => ({ tabs: [], activeTabId: null }) });
    expect(await captureSubagentPage(port, new AbortController().signal)).toMatchObject({ status: 'unavailable' });
    expect(port.call).not.toHaveBeenCalled();
  });

  it('reports capture failure instead of pretending the page is empty', async () => {
    const port = layer({ call: vi.fn(async () => ({ ok: false, text: 'error CAPTURE_FAILED' })) });
    const result = await captureSubagentPage(port, new AbortController().signal);
    expect(result.status).toBe('unavailable');
    expect(result.text).toContain('CAPTURE_FAILED');
  });

  it('keeps the closing boundary and announces truncation within a fixed budget', async () => {
    const port = layer({
      call: vi.fn(async () => ({
        ok: true,
        text: `<<<page-content ab12>>>\n${'x'.repeat(30_000)}\n<<<end-page-content ab12>>>`,
      })),
    });
    const result = await captureSubagentPage(port, new AbortController().signal);
    expect(result.status).toBe('partial');
    expect(result.text.length).toBeLessThan(16_200);
    expect(result.text).toContain('<<<end-page-content ab12>>>');
    expect(result.text).toContain('truncated');
  });

  it('does not dispatch a capture after Stop', async () => {
    const controller = new AbortController();
    controller.abort();
    const port = layer();
    await expect(captureSubagentPage(port, controller.signal)).rejects.toThrow();
    expect(port.call).not.toHaveBeenCalled();
  });
});
