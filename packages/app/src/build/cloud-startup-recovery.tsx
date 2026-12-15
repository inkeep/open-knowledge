import { readFileSync } from 'node:fs';
import { SUPPORTED_LOCALES } from '@inkeep/openknowledge-core/i18n/locales';
import { type Messages, setupI18n } from '@lingui/core';
import { renderToStaticMarkup } from 'react-dom/server';
import { Button } from '../components/ui/base-button';

export function renderCloudStartupRecovery(): string {
  const i18n = setupI18n();
  const copy = Object.fromEntries(
    SUPPORTED_LOCALES.map((locale) => {
      const catalog = new URL(`../locales/${locale}/messages.json`, import.meta.url);
      const { messages }: { messages: Messages } = JSON.parse(readFileSync(catalog, 'utf8'));
      i18n.loadAndActivate({ locale, messages });
      return [
        locale,
        {
          status: i18n._({
            id: 'cloud.startup.unavailable',
            message: "OpenKnowledge couldn't start",
          }),
          reload: i18n._({ id: 'cloud.startup.reload', message: 'Reload' }),
        },
      ];
    }),
  );

  return renderToStaticMarkup(
    <>
      <template data-ok-cloud-startup-panel="">
        <main id="ok-cloud-startup-panel">
          <p role="status" className="text-base font-medium" />
        </main>
      </template>
      <template
        id="ok-cloud-startup-recovery"
        data-panel-class="flex min-h-dvh flex-col items-center justify-center gap-3 p-6 text-center"
        data-messages={JSON.stringify(copy)}
      >
        <Button type="button" variant="outline" className="focus-visible:outline-hidden" />
      </template>
    </>,
  );
}
