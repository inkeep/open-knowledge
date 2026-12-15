import { realpathSync } from 'node:fs';
import type { LoneFileSession } from '@inkeep/openknowledge-core/shell-bridge';
import { expect } from './smoke-test';

interface SessionProbePage {
  evaluate(fn: () => Promise<string | null>): Promise<string | null>;
}

interface SessionProbeApp<TPage> {
  windows(): TPage[];
}

interface SessionAnswerPage {
  evaluate(fn: () => Promise<LoneFileSession | null>): Promise<LoneFileSession | null>;
}

export async function loneFileSessionOf(page: SessionAnswerPage): Promise<LoneFileSession> {
  const session = await page.evaluate(
    async () => (await window.okDesktop?.loneFile?.session()) ?? null,
  );
  if (session === null) throw new Error('the lone-file window answered no lone-file session');
  return session;
}

function loneFilePathOf(page: SessionProbePage): Promise<string | null> {
  return page.evaluate(async () => (await window.okDesktop?.loneFile?.session())?.path ?? null);
}

export async function loneFileWindowPaths<TPage extends SessionProbePage>(
  app: SessionProbeApp<TPage>,
): Promise<string[]> {
  const paths: string[] = [];
  for (const page of app.windows()) {
    const path = await loneFilePathOf(page);
    if (path !== null) paths.push(realpathSync.native(path));
  }
  return paths.sort();
}

export async function waitForLoneFileWindowAt<TPage extends SessionProbePage>(
  app: SessionProbeApp<TPage>,
  filePath: string,
  options: { readonly timeout: number },
): Promise<TPage> {
  const wanted = realpathSync.native(filePath);
  let found: TPage | undefined;
  await expect(async () => {
    const shown: string[] = [];
    for (const page of app.windows()) {
      const path = await loneFilePathOf(page);
      if (path === null) continue;
      shown.push(path);
      if (realpathSync.native(path) === wanted) {
        found = page;
        return;
      }
    }
    throw new Error(
      `no lone-file window shows ${wanted}; the lone-file windows show ${JSON.stringify(shown)}`,
    );
  }).toPass({ timeout: options.timeout });
  if (found === undefined) throw new Error(`no lone-file window shows ${wanted}`);
  return found;
}
