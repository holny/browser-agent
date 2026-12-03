import { useEffect, useState } from 'react';
import {
  agentKeysStorage,
  resolveAgentPassword,
  settingsStorage,
  type AgentConfig,
  type Settings,
} from '@src/store/settings';
import { listProviders } from '@src/opencode-v1';
import { listModels } from '@src/opencode-v2';
import { useStorage } from '@src/ui/hooks';
import { Select } from '@src/ui/components';
import { t } from '@src/ui/i18n';

type ModelChoice = { providerID: string; modelID: string; label: string };
const valueOf = (model: { providerID: string; modelID: string }) => JSON.stringify([model.providerID, model.modelID]);

export function SubagentModelSelect({
  agent,
  directory,
  settings,
}: {
  agent: AgentConfig;
  directory: string;
  settings: Settings;
}) {
  const keys = useStorage(agentKeysStorage, {});
  const password = resolveAgentPassword(keys, agent);
  const { id, kind, url, username } = agent;
  const requestKey = JSON.stringify([id, kind, url, username, directory, password]);
  const [result, setResult] = useState<{
    key: string;
    signal: AbortSignal;
    models: ModelChoice[];
    failed?: boolean;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    const options = { baseUrl: url, directory, username, password, signal };
    const load = async () => {
      try {
        const models: ModelChoice[] =
          kind === 'opencode-v1'
            ? (await listProviders(options)).flatMap(provider =>
                provider.connected === false
                  ? []
                  : provider.models.map(model => ({
                      providerID: provider.id,
                      modelID: model.id,
                      label: `${model.name} · ${provider.name}`,
                    })),
              )
            : (await listModels(options)).map(model => ({
                providerID: model.providerID,
                modelID: model.modelID,
                label: `${model.name} · ${model.providerName || model.providerID}`,
              }));
        if (!controller.signal.aborted) setResult({ key: requestKey, signal: controller.signal, models });
      } catch {
        if (!controller.signal.aborted)
          setResult({ key: requestKey, signal: controller.signal, models: [], failed: true });
      }
    };
    void load();
    return () => controller.abort();
  }, [id, kind, url, username, directory, password, requestKey]);

  const loaded = result?.key === requestKey && !result.signal.aborted ? result : null;
  const saved = settings.subagentModels?.[id];
  const selected = saved?.providerID && saved.modelID ? valueOf(saved) : '';
  return (
    <div className="flex flex-col gap-2">
      <Select
        aria-label={t('settings.task.defaultModel')}
        className="w-72 max-w-full"
        value={selected}
        disabled={!loaded || loaded.failed}
        onChange={event => {
          if (!loaded || loaded.signal.aborted || loaded.failed) return;
          const value = event.target.value;
          const model = loaded.models.find(item => valueOf(item) === value);
          if (value && !model) return;
          void settingsStorage.set(current => {
            const subagentModels = { ...current.subagentModels };
            if (model) subagentModels[id] = { providerID: model.providerID, modelID: model.modelID };
            else delete subagentModels[id];
            return { ...current, subagentModels };
          });
        }}>
        <option value="">{t('settings.task.serviceDefault')}</option>
        {selected && !loaded?.models.some(model => valueOf(model) === selected) ? (
          <option value={selected} disabled>
            {t('settings.task.modelUnavailable')}
          </option>
        ) : null}
        {loaded?.models.map(model => (
          <option key={valueOf(model)} value={valueOf(model)}>
            {model.label}
          </option>
        ))}
      </Select>
      {loaded?.failed ? (
        <p role="alert" className="text-sm text-red-600">
          {t('settings.task.modelLoadFailed')}
        </p>
      ) : null}
    </div>
  );
}
