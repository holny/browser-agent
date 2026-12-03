import { describe, expect, it } from 'vitest';
import { agentSystemPrompt } from '../prompt';

describe('subagent delegation guidance', () => {
  const prompt = agentSystemPrompt({ tools: ['subagent', 'save_file', 'done'] });

  it('preserves the full requested delegated scope rather than requesting text alone', () => {
    expect(prompt).toContain('Preserve the full scope the user asked to delegate');
    expect(prompt).toContain('summarizing, refining, writing, destination, format and verification');
    expect(prompt).toContain('do not reduce a requested file deliverable to returned text');
  });

  it('asks the child to write and check a requested file and return its path', () => {
    expect(prompt).toContain('If the user asks the subagent to save a file');
    expect(prompt).toContain(
      'write the file with its available tools, check the saved content and return the actual path',
    );
    expect(prompt).toContain('Do not silently substitute your own save_file or browser download');
  });

  it('does not turn summary-only requests into file creation', () => {
    expect(prompt).toContain('For summary-only requests, return the summary without requiring a file');
  });

  it('requires explicit alternative model selection and checked recovery, not unchanged defaults', () => {
    expect(prompt).toContain('actively choose a different registered providerID/modelID pair');
    expect(prompt).toContain('do not resend the failing default unchanged or omit the pair');
    expect(prompt).toContain('First verify remote idle and inspect side effects');
    expect(prompt).toContain('recoveryChecked=true');
    expect(prompt).toContain('Candidates are registered, not verified healthy');
    expect(prompt).toContain('An observed tool count of zero does not prove no side effects');
    expect(prompt).toContain('native filesystem tools (such as write)');
    expect(prompt).toContain('do not assume it has save_file');
  });

  it('reports blocked file work without bypassing permissions or inventing browser capabilities', () => {
    expect(prompt).toContain('If writing or checking is unavailable or denied, report what remains unverified');
    expect(prompt).toContain('do not bypass permissions or claim the file was saved');
    expect(prompt).toContain('You own browser actions.');
    expect(prompt).toContain('pass the verified result back with the same sessionID');
    expect(prompt).toContain('Do not repeat a denied action or automatically restart a task the user stopped.');
  });

  it('omits delegation guidance when the subagent tool is unavailable', () => {
    const withoutSubagent = agentSystemPrompt({ tools: ['save_file', 'done'] });
    expect(withoutSubagent).not.toContain('Preserve the full scope');
    expect(withoutSubagent).not.toContain('If the user asks the subagent to save a file');
  });
});
