import { v1Fetch, v1Headers, v1Json } from './auth';
import type { V1Credentials } from './auth';

export interface V1Question {
  question: string;
  header: string;
  options: { label: string; description: string }[];
  multiple: boolean;
  custom: boolean;
}

export interface V1QuestionRequest {
  id: string;
  sessionID: string;
  questions: V1Question[];
}

type Connection = V1Credentials & { baseUrl: string; directory: string; signal?: AbortSignal };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

export function readQuestionRequest(value: unknown): V1QuestionRequest | null {
  const data = record(value);
  if (!data || !text(data.id, 512) || !text(data.sessionID, 512) || !Array.isArray(data.questions)) return null;
  if (!data.questions.length || data.questions.length > 100) return null;
  const questions: V1Question[] = [];
  for (const item of data.questions) {
    const question = record(item);
    if (!question || !text(question.question, 10000) || !text(question.header, 1000)) return null;
    if (!Array.isArray(question.options) || question.options.length > 100) return null;
    if (question.multiple !== undefined && typeof question.multiple !== 'boolean') return null;
    if (question.custom !== undefined && typeof question.custom !== 'boolean') return null;
    const options: V1Question['options'] = [];
    for (const item of question.options) {
      const option = record(item);
      if (
        !option ||
        !text(option.label, 1000) ||
        typeof option.description !== 'string' ||
        option.description.length > 10000
      )
        return null;
      options.push({ label: option.label, description: option.description });
    }
    questions.push({
      question: question.question,
      header: question.header,
      options,
      multiple: question.multiple === true,
      custom: question.custom !== false,
    });
  }
  return { id: data.id, sessionID: data.sessionID, questions };
}

function urlFor(options: Connection, path: string): URL {
  const url = new URL(`${options.baseUrl.replace(/\/+$/, '')}${path}`);
  url.searchParams.set('directory', options.directory);
  return url;
}

function signal(options: Connection): AbortSignal {
  return options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000);
}

export async function listQuestions(options: Connection): Promise<V1QuestionRequest[]> {
  const response = await v1Fetch(urlFor(options, '/question'), {
    headers: v1Headers(options),
    signal: signal(options),
  });
  if (!response.ok) throw new Error(`V1 pending questions: HTTP ${response.status}`);
  const data = await v1Json(response);
  if (!Array.isArray(data) || data.length > 1000) throw new Error('Invalid V1 pending questions response');
  const requests = data.map(readQuestionRequest);
  if (requests.some(item => item === null)) throw new Error('Invalid V1 pending questions response');
  return requests as V1QuestionRequest[];
}

async function resolveQuestion(
  options: Connection & { requestID: string },
  action: 'reply' | 'reject',
  body?: string,
): Promise<void> {
  const response = await v1Fetch(urlFor(options, `/question/${encodeURIComponent(options.requestID)}/${action}`), {
    method: 'POST',
    headers: v1Headers(options, body === undefined ? undefined : { 'content-type': 'application/json' }),
    signal: signal(options),
    body,
  });
  if (!response.ok) throw new Error(`V1 question response: HTTP ${response.status}`);
  if ((await v1Json(response)) !== true) throw new Error('V1 question response was not accepted');
}

export function replyQuestion(options: Connection & { requestID: string; answers: string[][] }): Promise<void> {
  return resolveQuestion(options, 'reply', JSON.stringify({ answers: options.answers }));
}

export function rejectQuestion(options: Connection & { requestID: string }): Promise<void> {
  return resolveQuestion(options, 'reject');
}
