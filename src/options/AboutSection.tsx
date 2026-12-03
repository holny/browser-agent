import { SettingsCard } from './SettingsCard';
import { t } from '@src/ui/i18n';

export function AboutSection() {
  const manifest = chrome.runtime.getManifest();
  return (
    <div className="flex flex-col gap-6">
      <h2 className="sr-only">{t('settings.nav.about')}</h2>
      <SettingsCard title={"BrowserAgent"} className="flex flex-col gap-1">
        <p className="text-sm">{t('about.version', { version: manifest.version })}</p>
      </SettingsCard>
    </div>
  );
}
