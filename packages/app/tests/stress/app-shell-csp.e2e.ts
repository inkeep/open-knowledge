import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { Page, Route } from '@playwright/test';
import { type ApiHelpers, expect, test } from './_helpers';

test.use({ workerServerEnv: { OK_TEST_PRODUCTION_SHELL: '1' } });

type PolicyViolationLog = Window & { shellPolicyViolations?: string[] };

const ownedContentPaths: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { force: true });
});

function writeTextBoard(contentDir: string, text: string): string {
  const board = `shell-csp-${randomUUID().slice(0, 8)}.excalidraw`;
  ownedContentPaths.push(join(contentDir, board));
  const label = {
    id: 'policy-label',
    type: 'text',
    x: 0,
    y: 0,
    width: 160,
    height: 25,
    text,
    originalText: text,
    fontSize: 20,
    fontFamily: 5,
  };
  writeFileSync(
    join(contentDir, board),
    JSON.stringify({ type: 'excalidraw', version: 2, elements: [label], appState: {}, files: {} }),
  );
  return board;
}

async function openSeededDoc(
  page: Page,
  api: ApiHelpers,
  heading: string,
  body = '',
  frontmatter = '',
) {
  const documentPath = `shell-csp-${randomUUID().slice(0, 8)}`;
  await api.createPage(`${documentPath}.md`);
  await api.replaceDoc(documentPath, `${frontmatter}# ${heading}\n\n${body}`);
  await page.goto(`/#/${documentPath}.md`);
  await expect(page.getByRole('heading', { name: heading })).toBeVisible();
}

test('every shell document sirv serves carries the shell policy and the preview frame its own', async ({
  page,
}) => {
  const policyOf = async (path: string) => {
    const response = await page.request.get(path);
    expect(response.status(), path).toBe(200);
    return response.headers()['content-security-policy'] ?? '';
  };

  const shellPolicy = await policyOf('/');
  expect(shellPolicy).toBe(
    "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self' vscode-webview: vscode-file://vscode-app",
  );
  for (const fallbackPath of ['/@x.y', '/notes.v2/', '/x@y.html']) {
    expect(await policyOf(fallbackPath), fallbackPath).toBe(shellPolicy);
  }

  expect(await policyOf('/uninstall.html')).toBe(shellPolicy);
  expect(await policyOf('/uninstall')).toBe(shellPolicy);

  const framePolicy = "sandbox allow-scripts; frame-ancestors 'self'";
  expect(await policyOf('/assets/preview-frame.html')).toBe(framePolicy);
  expect(await policyOf('/assets/preview-frame')).toBe(framePolicy);
});

test('another site cannot show the app inside its page, while the app can show its own pages', async ({
  page,
  api,
}) => {
  const heading = 'Shown in place';
  const documentPath = `shell-csp-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: `# ${heading}\n` }]);
  await page.goto(`/#/${documentPath}.md`);
  await expect(page.getByRole('heading', { name: heading })).toBeVisible();
  const appAddress = page.url();
  const appHost = new URL(appAddress).host;
  const hostPage = `<!doctype html><iframe src="${appAddress}"></iframe>`;
  const fulfillHostPage = (route: Route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: hostPage });

  const ownHost = `${new URL(appAddress).origin}/shell-framing-host-${randomUUID().slice(0, 8)}`;
  await page.route(ownHost, fulfillHostPage);
  await page.goto(ownHost);
  await expect(page.frameLocator('iframe').getByRole('heading', { name: heading })).toBeVisible();

  const otherSite = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(hostPage);
  });
  await once(otherSite.listen(0, '127.0.0.1'), 'listening');
  try {
    const address = otherSite.address();
    if (address === null || typeof address === 'string') throw new Error('No HTTP address');
    const appResponse = page.waitForResponse(
      (response) =>
        response.request().isNavigationRequest() && new URL(response.url()).host === appHost,
    );
    const refusal = page.waitForEvent(
      'console',
      (message) => message.text().includes(appHost) && message.text().includes('frame-ancestors'),
    );
    await page.goto(`http://127.0.0.1:${address.port}/`);
    expect((await appResponse).status()).toBe(200);
    await refusal;
    expect(
      page
        .mainFrame()
        .childFrames()
        .map((frame) => frame.url()),
    ).not.toContain(appAddress);
  } finally {
    otherSite.closeAllConnections();
    await new Promise((resolve) => otherSite.close(resolve));
  }
});

test('the web shell refuses an injected inline event handler', async ({ page, api }) => {
  await openSeededDoc(page, api, 'Shell policy');

  const outcome = await page.evaluate(
    () =>
      new Promise<{ ran: boolean; directive: string }>((resolve) => {
        const probe = window as Window & { injectedHandlerRan?: boolean };
        const timer = setTimeout(
          () => resolve({ ran: Boolean(probe.injectedHandlerRan), directive: '' }),
          5_000,
        );
        document.addEventListener(
          'securitypolicyviolation',
          (event) => {
            clearTimeout(timer);
            resolve({
              ran: Boolean(probe.injectedHandlerRan),
              directive: event.effectiveDirective,
            });
          },
          { once: true },
        );
        const host = document.createElement('div');
        host.innerHTML = '<img src="data:," alt="" onerror="window.injectedHandlerRan = true">';
        document.body.append(host);
      }),
  );

  expect(outcome.ran).toBe(false);
  expect(outcome.directive).toMatch(/^script-src/);
});

test('the editor, Mermaid, Excalidraw, highlighting, properties and html previews keep working under the shell policy', async ({
  page,
  api,
  workerServer,
}) => {
  const board = writeTextBoard(workerServer.contentDir, 'Policy board');
  await page.addInitScript(() => {
    const violations: string[] = [];
    (window as PolicyViolationLog).shellPolicyViolations = violations;
    document.addEventListener('securitypolicyviolation', (event) => {
      violations.push(
        `${event.effectiveDirective} ${event.blockedURI} at ${event.sourceFile}:${event.lineNumber}:${event.columnNumber}`,
      );
    });
  });

  await openSeededDoc(
    page,
    api,
    'Under policy',
    [
      '```mermaid',
      'flowchart TD',
      '  A[Start] --> B[Finish]',
      '```',
      '',
      '```html preview',
      '<div id="probe">before</div>',
      "<script>document.getElementById('probe').textContent = 'ran';</script>",
      '```',
      '',
      '```ts',
      'const answer: number = 42;',
      '```',
      '',
      `<Excalidraw src="/${board}" />`,
      '',
    ].join('\n'),
    '---\nowner: policy-probe\n---\n\n',
  );

  await expect(
    page.locator('[data-component-type="mermaid"].mermaid-ready .nodeLabel', { hasText: 'Start' }),
  ).toBeVisible();
  await expect(page.frameLocator('iframe[title="HTML preview"]').locator('#probe')).toHaveText(
    'ran',
  );
  await expect(
    page.locator('.ok-codeblock[data-language="ts"] .hljs-keyword', { hasText: 'const' }),
  ).toBeVisible();
  await expect(page.getByText('policy-probe').first()).toBeVisible();
  await expect(page.getByTestId('excalidraw-embed-snapshot')).toBeVisible({ timeout: 30_000 });
  expect(
    await page.evaluate(() => (window as PolicyViolationLog).shellPolicyViolations ?? []),
  ).toEqual([]);
});
