import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, mergeSettings } from '../settings';

describe('subagent settings migration', () => {
  it('migrates the old names without losing configured preferences', () => {
    const settings = mergeSettings({ taskAgentIds: ['v1', 'v2'], taskTimeoutSec: 60 });
    expect(settings).toMatchObject({ subagentAgentIds: ['v1', 'v2'], subagentTimeoutSec: 60 });
    expect(settings).not.toHaveProperty('taskAgentIds');
    expect(settings).not.toHaveProperty('taskTimeoutSec');
  });
  it('keeps new values in preference to legacy values', () => {
    expect(mergeSettings({ subagentTimeoutSec: 90, taskTimeoutSec: 60 }).subagentTimeoutSec).toBe(90);
    expect(DEFAULT_SETTINGS.subagentTimeoutSec).toBe(300);
  });
});
