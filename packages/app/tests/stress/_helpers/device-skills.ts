import { join } from 'node:path';
import { createDeviceSkillsApi } from '@inkeep/openknowledge-server/device-skills-api';
import type { Page } from '@playwright/test';

const APP_ENTRY = '/src/main.tsx';
const DEVICE_SKILLS_PAGE = '/tests/stress/_helpers/device-skills-page.ts';

export async function serveDeviceSkills(
  page: Page,
  workerServer: { readonly contentDir: string },
): Promise<void> {
  const api = createDeviceSkillsApi({ home: join(workerServer.contentDir, '..', 'state') });
  await page.route(
    (url) => /^\/v1\/local\/device\/(detected-)?skills(\/|$)/.test(url.pathname),
    async (route) => {
      const sent = route.request();
      const body = sent.postDataBuffer();
      const answered = await api.handle(
        new Request(sent.url(), {
          method: sent.method(),
          headers: await sent.allHeaders(),
          ...(body === null ? {} : { body: new Uint8Array(body) }),
        }),
      );
      if (answered === undefined) return route.fulfill({ status: 404 });
      await route.fulfill({
        status: answered.status,
        headers: Object.fromEntries(answered.headers),
        body: Buffer.from(await answered.arrayBuffer()),
      });
    },
  );
  await page.route(
    (url) => url.pathname === APP_ENTRY && !url.searchParams.has('device-skills'),
    (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: `import '${DEVICE_SKILLS_PAGE}';\nimport '${APP_ENTRY}?device-skills';\n`,
      }),
  );
}
