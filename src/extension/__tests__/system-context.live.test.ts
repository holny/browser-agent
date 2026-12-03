import { describe, expect, it } from 'vitest';
import {
  createSession,
  listModels,
  probeService,
  promptSession,
  putSessionInstructions,
  subscribeEvents,
} from '@src/opencode-v2';
import {
  createSession as createV1Session,
  listProviders,
  promptAsync,
  readPartUpdated,
  subscribeEvents as subscribeV1Events,
} from '@src/opencode-v1';

const enabled = process.env.BROWSER_AGENT_LIVE_TEST === '1';
const v1Url = process.env.BROWSER_AGENT_V1_URL ?? 'http://127.0.0.1:49910';
const v2Url = process.env.BROWSER_AGENT_V2_URL ?? 'http://127.0.0.1:4096';
const directory = '/tmp';

describe.skipIf(!enabled)('live engine system-context isolation', () => {
  it('V2 stores instructions on only the selected session and does not add a user message', async () => {
    await probeService({ baseUrl: v2Url, directory });
    const target = await createSession({ baseUrl: v2Url, directory, title: 'BrowserAgent system isolation test' });
    const control = await createSession({ baseUrl: v2Url, directory, title: 'BrowserAgent isolation control' });
    const value = `BrowserAgent verification ${crypto.randomUUID()}`;
    await putSessionInstructions({ baseUrl: v2Url, sessionId: target, directory, key: 'browser-agent-test', value });
    const get = async (sessionId: string, suffix: string) => {
      const response = await fetch(`${v2Url}/api/${suffix.replace(':id', sessionId)}`, {
        signal: AbortSignal.timeout(10_000),
      });
      expect(response.ok).toBe(true);
      return response.json();
    };
    const entries = await get(target, 'experimental/session/:id/instructions/entries');
    expect(entries.data).toContainEqual({ key: 'browser-agent-test', value });
    const unrelated = await get(control, 'experimental/session/:id/instructions/entries');
    expect(JSON.stringify(unrelated)).not.toContain(value);
    const messages = await get(target, 'session/:id/message');
    expect(messages.data).toEqual([]);
  }, 30_000);

  it('V2 model follows session system instructions absent from user text', async () => {
    const models = await listModels({ baseUrl: v2Url });
    const model = models.find(m => /glm-5\.3-flash/.test(m.modelID));
    expect(model).toBeDefined();
    const sessionId = await createSession({
      baseUrl: v2Url,
      directory,
      title: 'BrowserAgent V2 system marker test',
      providerID: model!.providerID,
      modelID: model!.modelID,
    });
    const token = `BA_SYSTEM_${crypto.randomUUID().replaceAll('-', '')}`;
    await putSessionInstructions({
      baseUrl: v2Url,
      sessionId,
      directory,
      key: 'browser-agent-test',
      value: `For this verification only, reply with exactly this token, without tools or explanation: ${token}`,
    });
    const signal = AbortSignal.timeout(90_000);
    let output = '';
    let ready!: () => void;
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const connected = new Promise<void>(resolve => {
      ready = resolve;
    });
    const completed = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const stream = subscribeEvents({
      baseUrl: v2Url,
      signal,
      onEvent: event => {
        if (event.type === 'server.connected') ready();
        if (event.type === 'stream.ended') fail(new Error('V2 stream closed before completion'));
        if (event.sessionID !== sessionId) return;
        if (event.type === 'session.text.ended' && typeof event.text === 'string') output = event.text;
        if (event.type === 'session.execution.succeeded') finish();
        if (event.type === 'session.execution.failed') fail(new Error('V2 provider execution failed'));
      },
    });
    try {
      await connected;
      await promptSession({ baseUrl: v2Url, sessionId, text: '按系统中的验收规则作答。' });
      await completed;
      expect(output.trim()).toBe(token);
    } finally {
      stream.close();
    }
  }, 100_000);

  it('V1 model follows native system without appending instructions to user text', async () => {
    const providers = await listProviders({ baseUrl: v1Url, directory });
    const provider = providers.find(p => p.models.some(m => /glm-5\.3-flash/.test(m.id)));
    const model = provider?.models.find(m => /glm-5\.3-flash/.test(m.id));
    expect(model).toBeDefined();
    const session = await createV1Session({ baseUrl: v1Url, directory });
    const token = `BA_SYSTEM_${crypto.randomUUID().replaceAll('-', '')}`;
    const signal = AbortSignal.timeout(90_000);
    let output = '';
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const completed = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const stream = await subscribeV1Events({
      baseUrl: v1Url,
      directory,
      signal,
      onEvent: event => {
        if (event.type === 'stream.ended') fail(new Error('V1 stream closed before completion'));
        const properties = event.properties;
        if (properties.sessionID !== session.id) return;
        if (event.type === 'message.part.updated') {
          const part = readPartUpdated(properties);
          if (part?.type === 'text') output = part.text;
        }
        if (event.type === 'session.idle') finish();
        if (event.type === 'session.error') fail(new Error('V1 provider execution failed'));
      },
    });
    try {
      await promptAsync({
        baseUrl: v1Url,
        directory,
        sessionId: session.id,
        model: { providerID: provider!.id, modelID: model!.id },
        text: '按系统中的验收规则作答。',
        system: `For this verification only, reply with exactly this token, without tools or explanation: ${token}`,
        signal,
      });
      await completed;
      expect(output.trim()).toBe(token);
    } finally {
      stream.close();
    }
  }, 100_000);
});
