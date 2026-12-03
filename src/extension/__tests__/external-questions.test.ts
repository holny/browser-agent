import { describe, expect, it, vi } from 'vitest';
import { createExternalQuestionBridge } from '../external-questions';
import type * as questionModule from '@src/opencode-v1/questions';

vi.mock('@src/opencode-v1/questions', async importOriginal => {
  const original = await importOriginal<typeof questionModule>();
  return {
    ...original,
    listQuestions: vi.fn(async () => []),
    replyQuestion: vi.fn(async () => {}),
    rejectQuestion: vi.fn(async () => {}),
  };
});

import { listQuestions, replyQuestion, rejectQuestion } from '@src/opencode-v1/questions';

const request = {
  id: 'q1',
  sessionID: 's1',
  questions: [
    { header: 'Pick', question: 'Which?', options: [{ label: 'A', description: '' }], multiple: false, custom: false },
  ],
};

describe('external questions', () => {
  it('withdraws a remotely answered question and resumes waiting after refresh', async () => {
    let signal!: AbortSignal;
    const onWaiting = vi.fn();
    const bridge = createExternalQuestionBridge({
      baseUrl: 'http://localhost',
      directory: '/tmp',
      sessionId: 's1',
      signal: new AbortController().signal,
      ask: (_request, promptSignal) => {
        signal = promptSignal;
        return new Promise(() => {});
      },
      onWaiting,
      onError: vi.fn(),
    });
    bridge.handle({ type: 'question.asked', properties: request });
    vi.mocked(listQuestions).mockResolvedValueOnce([]);
    await bridge.refresh();
    expect(signal.aborted).toBe(true);
    expect(onWaiting.mock.calls).toEqual([[true], [false]]);
    bridge.close();
  });

  it('preserves questions arriving while a snapshot is in flight', async () => {
    let complete!: (value: questionModule.V1QuestionRequest[]) => void;
    vi.mocked(listQuestions).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          complete = resolve;
        }),
    );
    let signal!: AbortSignal;
    const bridge = createExternalQuestionBridge({
      baseUrl: 'http://localhost',
      directory: '/tmp',
      sessionId: 's1',
      signal: new AbortController().signal,
      ask: (_request, promptSignal) => {
        signal = promptSignal;
        return new Promise(() => {});
      },
      onError: vi.fn(),
    });
    const refresh = bridge.refresh();
    bridge.handle({ type: 'question.asked', properties: request });
    complete([]);
    await refresh;
    expect(signal.aborted).toBe(false);
    bridge.close();
  });

  it('preserves an existing question re-announced during a snapshot', async () => {
    let complete!: (value: questionModule.V1QuestionRequest[]) => void;
    vi.mocked(listQuestions).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          complete = resolve;
        }),
    );
    let signal!: AbortSignal;
    const bridge = createExternalQuestionBridge({
      baseUrl: 'http://localhost',
      directory: '/tmp',
      sessionId: 's1',
      signal: new AbortController().signal,
      ask: (_request, promptSignal) => {
        signal = promptSignal;
        return new Promise(() => {});
      },
      onError: vi.fn(),
    });
    bridge.handle({ type: 'question.asked', properties: request });
    const refresh = bridge.refresh();
    bridge.handle({ type: 'question.asked', properties: request });
    complete([]);
    await refresh;
    expect(signal.aborted).toBe(false);
    bridge.close();
  });

  it('ignores an older refresh that completes after a newer snapshot', async () => {
    let complete!: (value: questionModule.V1QuestionRequest[]) => void;
    vi.mocked(listQuestions).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          complete = resolve;
        }),
    );
    vi.mocked(listQuestions).mockResolvedValueOnce([request]);
    let signal!: AbortSignal;
    const bridge = createExternalQuestionBridge({
      baseUrl: 'http://localhost',
      directory: '/tmp',
      sessionId: 's1',
      signal: new AbortController().signal,
      ask: (_request, promptSignal) => {
        signal = promptSignal;
        return new Promise(() => {});
      },
      onError: vi.fn(),
    });
    bridge.handle({ type: 'question.asked', properties: request });
    const older = bridge.refresh();
    await bridge.refresh();
    complete([]);
    await older;
    expect(signal.aborted).toBe(false);
    bridge.close();
  });

  it.each(['question.replied', 'question.rejected'])(
    'does not resurrect a question after %s during refresh',
    async type => {
      let complete!: (value: questionModule.V1QuestionRequest[]) => void;
      vi.mocked(listQuestions).mockImplementationOnce(
        () =>
          new Promise(resolve => {
            complete = resolve;
          }),
      );
      const ask = vi.fn(() => new Promise<unknown>(() => {}));
      const bridge = createExternalQuestionBridge({
        baseUrl: 'http://localhost',
        directory: '/tmp',
        sessionId: 's1',
        signal: new AbortController().signal,
        ask,
        onError: vi.fn(),
      });
      const refresh = bridge.refresh();
      bridge.handle({ type, properties: { sessionID: 's1', requestID: 'q1' } });
      complete([request]);
      await refresh;
      expect(ask).not.toHaveBeenCalled();
      bridge.close();
    },
  );

  it('preserves pending prompts when listing fails', async () => {
    vi.mocked(listQuestions).mockRejectedValueOnce(new Error('offline'));
    let signal!: AbortSignal;
    const onError = vi.fn();
    const onWaiting = vi.fn();
    const bridge = createExternalQuestionBridge({
      baseUrl: 'http://localhost',
      directory: '/tmp',
      sessionId: 's1',
      signal: new AbortController().signal,
      ask: (_request, promptSignal) => {
        signal = promptSignal;
        return new Promise(() => {});
      },
      onWaiting,
      onError,
    });
    bridge.handle({ type: 'question.asked', properties: request });
    await bridge.refresh();
    expect(signal.aborted).toBe(false);
    expect(onWaiting.mock.calls).toEqual([[true]]);
    expect(onError).toHaveBeenCalledOnce();
    bridge.close();
  });

  it('suppresses a failed rejection after stop', async () => {
    let fail!: (reason: Error) => void;
    vi.mocked(rejectQuestion).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const abort = new AbortController();
    const onError = vi.fn();
    const bridge = createExternalQuestionBridge({
      baseUrl: 'http://localhost',
      directory: '/tmp',
      sessionId: 's1',
      signal: abort.signal,
      ask: () => new Promise(() => {}),
      onError,
    });
    bridge.handle({ type: 'question.asked', properties: request });
    abort.abort();
    fail(new Error('offline'));
    await vi.waitFor(() => expect(onError).not.toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports a failed rejection while active', async () => {
    vi.mocked(rejectQuestion).mockRejectedValueOnce(new Error('offline'));
    const onError = vi.fn();
    const bridge = createExternalQuestionBridge({
      baseUrl: 'http://localhost',
      directory: '/tmp',
      sessionId: 's1',
      signal: new AbortController().signal,
      ask: async () => 'reject',
      onError,
    });
    bridge.handle({ type: 'question.asked', properties: request });
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    bridge.close();
  });
  it('only presents owned questions once and sends the user answer', async () => {
    const ask = vi.fn(async () => [['A']]);
    const bridge = createExternalQuestionBridge({
      baseUrl: 'http://localhost',
      directory: '/tmp',
      sessionId: 's1',
      signal: new AbortController().signal,
      ask,
      onError: vi.fn(),
    });
    bridge.handle({ type: 'question.asked', properties: { ...request, sessionID: 'other' } });
    bridge.handle({ type: 'question.asked', properties: request });
    bridge.handle({ type: 'question.asked', properties: request });
    await vi.waitFor(() => expect(replyQuestion).toHaveBeenCalledOnce());
    expect(ask).toHaveBeenCalledOnce();
    expect(replyQuestion).toHaveBeenCalledWith(expect.objectContaining({ requestID: 'q1', answers: [['A']] }));
    bridge.close();
  });

  it('rejects invalid answers without forwarding them', async () => {
    vi.mocked(replyQuestion).mockClear();
    const onError = vi.fn();
    const bridge = createExternalQuestionBridge({
      baseUrl: 'http://localhost',
      directory: '/tmp',
      sessionId: 's1',
      signal: new AbortController().signal,
      ask: async () => [['unknown']],
      onError,
    });
    bridge.handle({ type: 'question.asked', properties: request });
    await vi.waitFor(() => expect(rejectQuestion).toHaveBeenCalled());
    expect(replyQuestion).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalled();
    bridge.close();
  });

  it('restores pending questions, deduplicates events and withdraws on stop', async () => {
    vi.mocked(listQuestions).mockResolvedValueOnce([request]);
    vi.mocked(rejectQuestion).mockClear();
    const abort = new AbortController();
    let promptSignal: AbortSignal | undefined;
    const ask = vi.fn((_request: questionModule.V1QuestionRequest, signal: AbortSignal) => {
      promptSignal = signal;
      return new Promise(() => {});
    });
    const bridge = createExternalQuestionBridge({
      baseUrl: 'http://localhost',
      directory: '/tmp',
      sessionId: 's1',
      signal: abort.signal,
      ask,
      onError: vi.fn(),
    });
    await bridge.refresh();
    bridge.handle({ type: 'question.asked', properties: request });
    expect(ask).toHaveBeenCalledOnce();
    abort.abort();
    expect(promptSignal?.aborted).toBe(true);
    await vi.waitFor(() => expect(rejectQuestion).toHaveBeenCalledOnce());
  });

  it('ignores foreign pending questions and foreign resolution events', async () => {
    vi.mocked(listQuestions).mockResolvedValueOnce([{ ...request, id: 'foreign', sessionID: 'other' }, request]);
    vi.mocked(replyQuestion).mockClear();
    vi.mocked(rejectQuestion).mockClear();
    let finish!: (answer: string[][]) => void;
    const ask = vi.fn(
      () =>
        new Promise<string[][]>(resolve => {
          finish = resolve;
        }),
    );
    const bridge = createExternalQuestionBridge({
      baseUrl: 'http://localhost',
      directory: '/tmp',
      sessionId: 's1',
      signal: new AbortController().signal,
      ask,
      onError: vi.fn(),
    });
    await bridge.refresh();
    bridge.handle({ type: 'question.rejected', properties: { sessionID: 'other', requestID: 'q1' } });
    expect(ask).toHaveBeenCalledOnce();
    finish([['A']]);
    await vi.waitFor(() => expect(replyQuestion).toHaveBeenCalledOnce());
    expect(replyQuestion).toHaveBeenCalledWith(expect.objectContaining({ requestID: 'q1' }));
    expect(rejectQuestion).not.toHaveBeenCalled();
    bridge.close();
  });

  it('reports a rejected server reply without claiming success', async () => {
    vi.mocked(replyQuestion).mockRejectedValueOnce(new Error('secret'));
    const onError = vi.fn();
    const bridge = createExternalQuestionBridge({
      baseUrl: 'http://localhost',
      directory: '/tmp',
      sessionId: 's1',
      signal: new AbortController().signal,
      ask: async () => [['A']],
      onError,
    });
    bridge.handle({ type: 'question.asked', properties: request });
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(onError.mock.calls[0]![0].message).not.toContain('secret');
    bridge.close();
  });
});
