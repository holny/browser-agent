import { resolveModel } from '@src/extension/models';
import { createModel, listModels, streamTurn } from '@src/llm';
import { testModel } from '@src/options/model-test';
import { loadExternalProviders } from '@src/store/external-providers';
import {
  agentsStorage,
  bindProviderApiKey,
  keysStorage,
  providersStorage,
  settingsStorage,
  setLive,
  selectableModels,
} from '@src/store/settings';
import { createSession, promptAsync, readSessionError, subscribeEvents } from '@src/opencode-v1';
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { assert } from './helpers';
import { defineCheck } from './registry';
import { STORAGE_PREFIX } from '@src/store/identifiers';

const llm = `${FIXTURE_ORIGIN}/__llm`;
const records = async () =>
  (await (await fetch(`${llm}/credentials`)).json()) as Array<{
    path: string;
    v1: boolean;
    v2: boolean;
    envelope: boolean;
    routed: boolean;
  }>;
const script = (replies: unknown[]) =>
  fetch(`${llm}/script`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ replies }),
  });

defineCheck({
  name: 'provider-security',
  title: 'Imported provider credential request boundaries',
  description:
    'Real V1/V2 imports, SDK runtime and settings probes use bound keys; mismatches and redirects fail closed, streamed errors omit credentials.',
  async run(args) {
    const before = await chrome.storage.local.get(
      ['providers', 'keys', 'agents', 'settings'].map(key => `${STORAGE_PREFIX}.${key}`),
    );
    try {
      await providersStorage.set([]);
      await keysStorage.set({});
      await fetch(`${llm}/reset`, { method: 'POST' });
      for (const version of ['v1', 'v2'] as const) {
        const imported = await loadExternalProviders({
          id: `security-${version}`,
          name: version,
          kind: version === 'v1' ? 'opencode-v1' : 'opencode-v2',
          url: `${FIXTURE_ORIGIN}/__import/${version}`,
        });
        assert(imported.providers === 1, `${version} import failed`);
        const provider = (await providersStorage.get()).find(p =>
          p.models.some(m => m.name === `import-model-${version}`),
        )!;
        const envelope = (await keysStorage.get())[provider.id];
        assert(envelope.startsWith('provider-key:'), 'Import did not bind its key');
        await listModels({ ...provider, apiKey: envelope });
        await script([{ toolCalls: [{ name: 'report_status', input: { status: 'ok' } }] }]);
        const tested = await testModel(provider, provider.models[0].name, envelope, true);
        assert(tested.result?.ok === true, `${version} settings test failed`);
        await script([{ text: 'normal fixture-import-v1 output is unchanged' }]);
        const resolved = await resolveModel({
          model: { providerId: provider.id, model: provider.models[0].name },
          reasoning: 'none',
        });
        const result = await streamTurn({
          chat: resolved.chat,
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          retry: { attempts: 1, baseMs: 0, maxMs: 0 },
        });
        assert(result.text === 'normal fixture-import-v1 output is unchanged', 'Normal output was redacted');
        const requests = (await records()).filter(record => record.path.endsWith('/chat/completions'));
        assert(requests.at(-1)?.[version] === true, `${version} SDK did not send the actual synthetic key`);
        if (version === 'v1') assert(requests.at(-1)?.routed === true, 'V1 proxy routing headers are missing');
        assert(
          (await records()).some(record => record.path.endsWith('/models') && record[version]),
          `${version} settings list used the wrong key`,
        );
        assert(!(await records()).some(record => record.envelope), 'Envelope reached the server');
        await keysStorage.set(keys => ({ ...keys, [provider.id]: `fixture-import-${version}` }));
        await agentsStorage.set([
          {
            id: `security-${version}`,
            name: version,
            kind: version === 'v1' ? 'opencode-v1' : 'opencode-v2',
            url: `${FIXTURE_ORIGIN}/__import/${version}`,
          },
        ]);
        const selected = { providerId: provider.id, model: provider.models[0].name };
        await settingsStorage.set(settings => ({ ...settings, defaultModel: selected }));
        await setLive(`security-${version}`, { model: selected, reasoning: 'none' });
        await script([{ text: 'upgraded' }]);
        const upgraded = await resolveModel({ model: selected, reasoning: 'none' });
        const upgradeResult = await streamTurn({
          chat: upgraded.chat,
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          retry: { attempts: 1, baseMs: 0, maxMs: 0 },
        });
        assert(upgradeResult.text === 'upgraded', `${version} upgraded run failed`);
        assert((await records()).at(-1)?.[version] === true, `${version} upgraded run sent the wrong key`);
        assert(
          (await keysStorage.get())[provider.id].startsWith('provider-key:'),
          `${version} legacy key not upgraded`,
        );
        assert((await settingsStorage.get()).defaultModel?.providerId === provider.id, `${version} selection changed`);
        const count = (await records()).length;
        const changed = { ...provider, baseUrl: `${llm}/untrusted/v1` };
        await providersStorage.set(list => list.map(p => (p.id === provider.id ? changed : p)));
        let refused = false;
        try {
          await resolveModel({ model: { providerId: provider.id, model: provider.models[0].name }, reasoning: 'none' });
        } catch {
          refused = true;
        }
        assert(refused, 'Runtime accepted a mismatched key');
        refused = false;
        try {
          await listModels({ ...changed, apiKey: envelope });
        } catch {
          refused = true;
        }
        assert(refused, 'Settings accepted a mismatched key');
        try {
          await testModel(changed, provider.models[0].name, envelope, true);
          refused = false;
        } catch {
          refused = true;
        }
        assert(refused && (await records()).length === count, 'A mismatched credential caused a network request');
        await providersStorage.set(list => list.map(p => (p.id === provider.id ? provider : p)));
        const escaped = Array.from(
          `fixture-import-${version}`,
          char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
        ).join('');
        await script([{ error: escaped }]);
        const failed = await streamTurn({
          chat: resolved.chat,
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          retry: { attempts: 1, baseMs: 0, maxMs: 0 },
        });
        assert(!!failed.error && !failed.error.message.includes(escaped), 'SSE error reflected an escaped credential');
        const redirect = { ...provider, baseUrl: `${llm}/redirect/v1` };
        refused = false;
        try {
          await listModels({ ...redirect, apiKey: bindProviderApiKey(redirect, `fixture-import-${version}`) });
        } catch {
          refused = true;
        }
        assert(
          refused && !(await records()).some(record => record.path.endsWith('/sink')),
          'Redirect destination was reached',
        );
        const redirected = await streamTurn({
          chat: createModel({
            ...redirect,
            modelName: provider.models[0].name,
            apiKey: bindProviderApiKey(redirect, `fixture-import-${version}`),
          }),
          system: '',
          messages: [{ role: 'user', content: 'hi' }],
          retry: { attempts: 1, baseMs: 0, maxMs: 0 },
        });
        assert(
          !!redirected.error && !(await records()).some(record => record.path.endsWith('/sink')),
          'SDK followed a redirect',
        );
        const errors = { ...provider, baseUrl: `${llm}/error/v1` };
        let message = '';
        try {
          await listModels({ ...errors, apiKey: bindProviderApiKey(errors, 'fixture-import-v1') });
        } catch (error) {
          message = String(error);
        }
        assert(
          message.includes('401') && !message.includes('fixture-import') && !message.includes('\\u'),
          'HTTP error reflected credentials',
        );
      }
      const options = {
        baseUrl: `${FIXTURE_ORIGIN}/__v1auth`,
        directory: '/tmp/provider-security',
        username: '用户',
        password: ' fixture-密码🔐 ',
      };
      const session = await createSession(options);
      const abort = new AbortController();
      let finish!: (value: string) => void;
      const error = new Promise<string>(resolve => {
        finish = resolve;
      });
      const subscription = await subscribeEvents({
        ...options,
        signal: abort.signal,
        onEvent: event => {
          if (event.type === 'session.error') finish(JSON.stringify(readSessionError(event.properties)));
        },
      });
      try {
        await promptAsync({ ...options, sessionId: session.id, text: 'SECURITY-ERROR' });
        const text = await Promise.race([
          error,
          new Promise<string>((_, reject) => setTimeout(() => reject(new Error('V1 error timeout')), 5000)),
        ]);
        assert(text.includes('HTTP 401') && !/fixture|password|apiKey|%/.test(text), 'V1 reflected credential details');
      } finally {
        subscription.close();
        abort.abort();
      }
      let liveV1:
        | { importedModels: number; proxyModels: number; selectableModels: number; inference: string; status?: number }
        | undefined;
      if (typeof args.liveV1Url === 'string') {
        await providersStorage.set([]);
        await keysStorage.set({});
        const loaded = await loadExternalProviders({
          id: 'live-v1-probe',
          name: 'Live V1 probe',
          kind: 'opencode-v1',
          url: args.liveV1Url,
          directory: typeof args.liveV1Directory === 'string' ? args.liveV1Directory : '',
        });
        const providers = await providersStorage.get();
        const choices = selectableModels(providers, await keysStorage.get());
        assert(loaded.models > 0 && choices.length > 0, 'Live V1 provider import returned no usable models');
        const choice = choices.find(item => item.provider.externalName === 'fixture-provider');
        assert(choice, 'Live V1 fixture-provider provider was not imported');
        const resolved = await resolveModel({
          model: { providerId: choice.provider.id, model: choice.model.name },
          reasoning: 'none',
        });
        const result = await streamTurn({
          chat: resolved.chat,
          system: '',
          messages: [{ role: 'user', content: 'Reply OK.' }],
          maxOutputTokens: 64,
          signal: AbortSignal.timeout(15_000),
          retry: { attempts: 1, baseMs: 0, maxMs: 0 },
        });
        liveV1 = {
          importedModels: loaded.models,
          proxyModels: choices.filter(item => item.provider.externalName === 'fixture-provider').length,
          selectableModels: choices.length,
          inference: result.error
            ? result.error.network
              ? 'upstream-network-unavailable'
              : 'upstream-request-failed'
            : result.finish === 'aborted'
              ? 'upstream-request-timed-out'
              : 'answered',
          ...(result.error?.status ? { status: result.error.status } : {}),
        };
      }
      return {
        imports: ['v1', 'v2'],
        actualAuthorization: true,
        mismatchDispatches: 0,
        redirectDispatches: 0,
        streamedErrors: 'safe',
        ...(liveV1 ? { liveV1 } : {}),
      };
    } finally {
      await chrome.storage.local.set(before);
    }
  },
});
