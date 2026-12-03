import { afterEach, describe, expect, it, vi } from 'vitest';
import { listQuestions, readQuestionRequest, rejectQuestion, replyQuestion } from '../questions';

afterEach(() => vi.unstubAllGlobals());

const request = {
  id: 'q/1',
  sessionID: 'ses_1',
  questions: [{ question: 'Choose', header: 'Title', options: [{ label: 'A', description: 'First' }] }],
};
const options = { baseUrl: 'http://localhost:4096', directory: '/work space', username: 'user', password: 'secret' };

describe('V1 native question transport', () => {
  it('parses bounded questions without retaining tool output', () => {
    expect(readQuestionRequest({ ...request, tool: { output: 'secret' } })).toEqual({
      ...request,
      questions: [{ ...request.questions[0], multiple: false, custom: true }],
    });
    expect(readQuestionRequest({ ...request, questions: Array(101).fill(request.questions[0]) })).toBeNull();
  });

  it('lists authenticated directory scoped questions', async () => {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json([request]));
    vi.stubGlobal('fetch', fetch);
    expect(await listQuestions(options)).toEqual([readQuestionRequest(request)]);
    expect(fetch.mock.calls[0][0].searchParams.get('directory')).toBe('/work space');
    expect(new Headers(fetch.mock.calls[0][1].headers).get('authorization')).toBe(`Basic ${btoa('user:secret')}`);
  });

  it('fails closed on malformed pending requests instead of losing them during reconciliation', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json([{ ...request, questions: 'invalid' }])),
    );
    await expect(listQuestions(options)).rejects.toThrow('Invalid V1 pending questions response');
  });

  it('posts answers to the native route and refuses false or ambiguous responses', async () => {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json(false));
    vi.stubGlobal('fetch', fetch);
    await expect(replyQuestion({ ...options, requestID: 'q/1', answers: [['A']] })).rejects.toThrow();
    expect(fetch.mock.calls[0][0].pathname).toBe('/question/q%2F1/reply');
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({ answers: [['A']] });
    fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(replyQuestion({ ...options, requestID: 'q/1', answers: [['A']] })).rejects.toThrow();
    fetch.mockResolvedValueOnce(Response.json(true));
    await expect(replyQuestion({ ...options, requestID: 'q/1', answers: [['A']] })).resolves.toBeUndefined();
  });

  it('rejects without a body', async () => {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json(true));
    vi.stubGlobal('fetch', fetch);
    await rejectQuestion({ ...options, requestID: 'q/1' });
    expect(fetch.mock.calls[0][0].pathname).toBe('/question/q%2F1/reject');
    expect(fetch.mock.calls[0][1].body).toBeUndefined();
  });
});
