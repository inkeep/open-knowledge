import { randomUUID } from 'node:crypto';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { LOCAL_BRAIN_ALIAS } from '@inkeep/openknowledge-core/public-api-values';
import {
  type LinkGraphNode,
  type LinkGraphResolvedDocumentNode,
  LinkGraphSuccessSchema,
} from '@inkeep/openknowledge-core/schemas/api';
import type { Page } from '@playwright/test';
import {
  type ApiHelpers,
  answerExampleSite,
  createBrainSkill,
  deleteBrainSkill,
  escapeRegExp,
  expect,
  routeBrainMutation,
  settleFrames,
  test,
  waitForGraphSimulationSettled,
  writeBrainSkillFile,
} from './_helpers';
import { testDocumentPath } from './_helpers/test-document-path.ts';

type GraphHarness = {
  clickDoc: (documentPath: string) => boolean;
  clickBackground: () => boolean;
  clickExternal: (url: string) => boolean;
  getNodeVisualState: (documentPath: string) => string | null;
  getNodeClickPoint: (nodeKey: string) => {
    x: number;
    y: number;
  } | null;
  getLayoutMetrics: () => {
    graphHeight: number;
    containerHeight: number;
    availableHeight: number;
  };
  getLinkClickPoint: (
    sourceDocumentPath: string,
    targetPath: string,
  ) => { x: number; y: number } | null;
  isSimulationSettled: () => boolean;
};

interface GraphFixtures {
  suffix: string;
  alpha: string;
  beta: string;
  gamma: string;
  zeta: string;
  alphaPath: string;
  betaPath: string;
  gammaPath: string;
  zetaPath: string;
}

async function seedGraphFixtures(api: ApiHelpers, baseURL: string): Promise<GraphFixtures> {
  const suffix = randomUUID().slice(0, 8);
  const names = {
    suffix,
    alpha: `alpha-${suffix}`,
    beta: `beta-${suffix}`,
    gamma: `gamma-${suffix}`,
    zeta: `zeta-${suffix}`,
  };

  const fixtures: GraphFixtures = {
    ...names,
    alphaPath: testDocumentPath(names.alpha),
    betaPath: testDocumentPath(names.beta),
    gammaPath: testDocumentPath(names.gamma),
    zetaPath: testDocumentPath(names.zeta),
  };

  await api.seedDocs([
    {
      name: fixtures.alphaPath,
      markdown: `# Alpha\n\n[[${fixtures.beta}#deep-link]]\n\n[Example Docs](https://example.com/docs)`,
    },
    { name: fixtures.betaPath, markdown: '# Beta' },
    { name: fixtures.gammaPath, markdown: '# Gamma' },
    { name: fixtures.zetaPath, markdown: `# Zeta\n\n[[${fixtures.beta}]]` },
  ]);

  await expect
    .poll(
      async () => {
        const response = await fetch(`${baseURL}/v1/brains/local/links/orphans?mode=both`, {
          headers: { 'openknowledge-connection-type': 'browser' },
        });
        const data = (await response.json()) as {
          items?: Array<{ path: string }>;
        };
        const orphans = data.items?.map((entry) => entry.path) ?? [];
        return (
          orphans.includes(fixtures.gammaPath) &&
          !orphans.includes(fixtures.alphaPath) &&
          !orphans.includes(fixtures.betaPath) &&
          !orphans.includes(fixtures.zetaPath)
        );
      },
      { timeout: 10_000, intervals: [200, 500, 1000] },
    )
    .toBe(true);

  await expect
    .poll(
      async () => {
        const response = await fetch(`${baseURL}/v1/brains/local/links/hubs?limit=50`, {
          headers: { 'openknowledge-connection-type': 'browser' },
        });
        const data = (await response.json()) as {
          items?: Array<{ kind: string; target: string; count: number }>;
        };
        const betaHub = data.items?.find(
          (h) => h.kind === 'document' && h.target === fixtures.betaPath,
        );
        return betaHub ? `${betaHub.target}:${betaHub.count}` : '';
      },
      { timeout: 10_000, intervals: [200, 500, 1000] },
    )
    .toBe(`${fixtures.betaPath}:2`);

  return fixtures;
}

async function openGraph(
  page: Page,
  {
    documentPath,
    fullscreen = false,
  }: {
    documentPath: string;
    fullscreen?: boolean;
  },
) {
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForFunction(() => Boolean(window.__activeProvider?.isSynced), null, {
    timeout: 15_000,
  });
  await page.getByRole('tab', { name: 'Graph' }).click();
  await page.waitForFunction(
    () =>
      Boolean(
        (
          window as Window &
            typeof globalThis & {
              __graphHarness?: GraphHarness;
            }
        ).__graphHarness,
      ),
    null,
    { timeout: 10_000 },
  );

  if (fullscreen) {
    await page.getByLabel('Expand graph').click();
    await expect(getExpandedGraphIndicator(page)).toBeVisible();
  }
}

async function waitForGraphNode(page: Page, documentPath: string) {
  await page.waitForFunction(
    (targetDoc) =>
      (
        window as Window &
          typeof globalThis & {
            __graphHarness?: GraphHarness;
          }
      ).__graphHarness?.getNodeVisualState(targetDoc) !== null,
    documentPath,
    { timeout: 10_000 },
  );
}

function getGraphSurface(page: Page) {
  return page.getByRole('listbox', { name: 'Graph visualization of document links' });
}

function getExpandedGraphIndicator(page: Page) {
  return page.getByRole('group', { name: 'Expanded graph mode' });
}

async function clickGraphDoc(page: Page, documentPath: string) {
  return page.evaluate(
    (targetDoc) =>
      (
        window as Window &
          typeof globalThis & {
            __graphHarness?: GraphHarness;
          }
      ).__graphHarness?.clickDoc(targetDoc) ?? false,
    documentPath,
  );
}

async function clickGraphBackground(page: Page) {
  return page.evaluate(
    () =>
      (
        window as Window &
          typeof globalThis & {
            __graphHarness?: GraphHarness;
          }
      ).__graphHarness?.clickBackground() ?? false,
  );
}

async function clickGraphExternal(page: Page, url: string) {
  return page.evaluate(
    (targetUrl) =>
      (
        window as Window &
          typeof globalThis & {
            __graphHarness?: GraphHarness;
          }
      ).__graphHarness?.clickExternal(targetUrl) ?? false,
    url,
  );
}

async function getGraphNodeVisualState(page: Page, documentPath: string) {
  return page.evaluate(
    (targetDoc) =>
      (
        window as Window &
          typeof globalThis & {
            __graphHarness?: GraphHarness;
          }
      ).__graphHarness?.getNodeVisualState(targetDoc) ?? null,
    documentPath,
  );
}

async function getGraphNodeClickPoint(page: Page, nodeKey: string) {
  return page.evaluate(
    (targetNode) =>
      (
        window as Window &
          typeof globalThis & {
            __graphHarness?: GraphHarness;
          }
      ).__graphHarness?.getNodeClickPoint(targetNode) ?? null,
    nodeKey,
  );
}

async function waitForGraphNodeClickPoint(page: Page, nodeKey: string) {
  await expect
    .poll(async () => Boolean(await getGraphNodeClickPoint(page, nodeKey)), {
      timeout: 10_000,
      intervals: [100, 250, 500],
    })
    .toBe(true);
}

async function getGraphLayoutMetrics(page: Page) {
  return page.evaluate(
    () =>
      (
        window as Window &
          typeof globalThis & {
            __graphHarness?: GraphHarness;
          }
      ).__graphHarness?.getLayoutMetrics() ?? {
        graphHeight: 0,
        containerHeight: 0,
        availableHeight: 0,
      },
  );
}

async function getGraphLinkClickPoint(page: Page, sourceDocumentPath: string, targetPath: string) {
  return page.evaluate(
    ({ source, target }) =>
      (
        window as Window &
          typeof globalThis & {
            __graphHarness?: GraphHarness;
          }
      ).__graphHarness?.getLinkClickPoint(source, target) ?? null,
    { source: sourceDocumentPath, target: targetPath },
  );
}

async function waitForGraphLinkClickPoint(
  page: Page,
  sourceDocumentPath: string,
  targetPath: string,
) {
  await expect
    .poll(async () => Boolean(await getGraphLinkClickPoint(page, sourceDocumentPath, targetPath)), {
      timeout: 10_000,
      intervals: [100, 250, 500],
    })
    .toBe(true);
}

async function expectGraphToFillAvailableHeight(page: Page) {
  const metrics = await getGraphLayoutMetrics(page);
  expect(metrics.graphHeight).toBeGreaterThan(0);
  expect(Math.abs(metrics.availableHeight - metrics.graphHeight)).toBeLessThanOrEqual(16);
  expect(Math.abs(metrics.containerHeight - metrics.graphHeight)).toBeLessThanOrEqual(16);
}

test('fullscreen graph exposes Explore, Orphans, Hubs, and a visible orphan toggle', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha, fullscreen: true });

  await expect(page.getByRole('button', { name: 'Explore', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Orphans', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Hubs', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Orphans', exact: true }).click();

  const orphanPanel = page
    .locator('section')
    .filter({ has: page.getByText('Brain-level disconnected pages') });

  await expect(page.getByRole('button', { name: 'Both', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'No Incoming', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'No Outgoing', exact: true })).toBeVisible();

  const gammaButton = orphanPanel.getByRole('button', { name: fixtures.gamma });
  const alphaButton = orphanPanel.getByRole('button', { name: fixtures.alpha });
  const betaButton = orphanPanel.getByRole('button', { name: fixtures.beta });
  const zetaButton = orphanPanel.getByRole('button', { name: fixtures.zeta });

  await expect(gammaButton).toBeVisible();
  await expect(alphaButton).toHaveCount(0);
  await expect(betaButton).toHaveCount(0);
  await expect(zetaButton).toHaveCount(0);

  await page.getByRole('button', { name: 'No Incoming', exact: true }).click();
  await expect(orphanPanel.getByRole('button', { name: fixtures.alpha })).toBeVisible();
  await expect(orphanPanel.getByRole('button', { name: fixtures.zeta })).toBeVisible();

  await page.getByRole('button', { name: 'No Outgoing', exact: true }).click();
  await expect(orphanPanel.getByRole('button', { name: fixtures.beta })).toBeVisible();

  await orphanPanel.getByRole('button', { name: fixtures.gamma }).click();
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fixtures.gamma)}\\.md$`));
  await expect(getExpandedGraphIndicator(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Gamma', exact: true })).toBeVisible();

  await page.getByLabel('Expand graph').click();

  const hubsResponse = page.waitForResponse(
    (response) => response.ok() && response.url().includes('/links/hubs?limit=50'),
  );
  await page.getByRole('button', { name: 'Hubs', exact: true }).click();
  await hubsResponse;

  const hubsPanel = page.locator('section').filter({ has: page.getByText('Top linked pages') });
  await expect(hubsPanel.getByRole('button', { name: fixtures.beta })).toBeVisible();
  await hubsPanel.getByRole('button', { name: fixtures.beta }).click();
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fixtures.beta)}\\.md$`));
  await expect(getExpandedGraphIndicator(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Beta', exact: true })).toBeVisible();

  await page.getByLabel('Expand graph').click();
  await hubsPanel.getByRole('button', { name: fixtures.beta }).click();
  await expect(getExpandedGraphIndicator(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Beta', exact: true })).toBeVisible();
});

test('fullscreen graph selects a document before explicitly opening it', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha, fullscreen: true });
  await waitForGraphNode(page, fixtures.alphaPath);
  await waitForGraphNode(page, fixtures.betaPath);

  expect(await clickGraphDoc(page, fixtures.betaPath)).toBe(true);
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fixtures.alpha)}\\.md$`));

  const selectedDoc = page.getByLabel('Selected graph item', { exact: true });
  await expect(selectedDoc).toBeVisible();
  await expect(selectedDoc).toContainText('Beta');
  await expect(selectedDoc).toContainText(fixtures.beta);
  expect(await getGraphNodeVisualState(page, fixtures.alphaPath)).toBe('active');
  expect(await getGraphNodeVisualState(page, fixtures.betaPath)).toBe('selected');

  await selectedDoc.getByRole('button', { name: 'Open' }).click();
  await expect(getExpandedGraphIndicator(page)).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fixtures.beta)}\\.md#deep-link$`));
});

test('fullscreen graph selecting the active document shows the already-open state', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha, fullscreen: true });
  await waitForGraphNode(page, fixtures.alphaPath);

  expect(await clickGraphDoc(page, fixtures.alphaPath)).toBe(true);

  const selectedDoc = page.getByLabel('Selected graph item', { exact: true });
  await expect(selectedDoc).toBeVisible();
  await expect(selectedDoc).toContainText('Already open');
  await expect(selectedDoc).toContainText('Alpha');
  expect(await getGraphNodeVisualState(page, fixtures.alphaPath)).toBe('active-selected');

  const returnToDocument = selectedDoc.getByRole('button', {
    name: 'Back to document view',
    exact: true,
  });
  await returnToDocument.focus();
  await expect(returnToDocument).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(getExpandedGraphIndicator(page)).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fixtures.alpha)}\\.md$`));
  await expect(page.getByRole('heading', { name: 'Alpha', exact: true })).toBeVisible();
  await expect(page.getByLabel('Expand graph', { exact: true })).toBeFocused();
});

test('fullscreen graph background click clears selection', async ({ page, api, baseURL }) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha, fullscreen: true });
  await waitForGraphNode(page, fixtures.betaPath);

  expect(await clickGraphDoc(page, fixtures.betaPath)).toBe(true);
  const selectedDoc = page.getByLabel('Selected graph item', { exact: true });
  await expect(selectedDoc).toBeVisible();

  expect(await clickGraphBackground(page)).toBe(true);
  await expect(selectedDoc).toHaveCount(0);
});

test('graph canvas fills the available height in docked and fullscreen modes', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha });
  await waitForGraphNode(page, fixtures.alphaPath);
  await expectGraphToFillAvailableHeight(page);

  await page.getByLabel('Expand graph').click();
  await expect(getExpandedGraphIndicator(page)).toBeVisible();
  await waitForGraphNode(page, fixtures.alphaPath);
  await expectGraphToFillAvailableHeight(page);
});

test('fullscreen graph edge clicks clear selection on the first try', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha, fullscreen: true });
  await waitForGraphNode(page, fixtures.betaPath);
  await waitForGraphNodeClickPoint(page, fixtures.betaPath);
  await waitForGraphLinkClickPoint(page, fixtures.alphaPath, fixtures.betaPath);
  await waitForGraphSimulationSettled(page);

  const betaPoint = await hoverGraphNodeWithTooltip(page, fixtures.betaPath, 'Beta');

  const linkPoint = await getGraphLinkClickPoint(page, fixtures.alphaPath, fixtures.betaPath);
  expect(linkPoint).not.toBeNull();
  if (!linkPoint) {
    throw new Error('Expected an edge click point to be available');
  }

  await getGraphSurface(page).click({
    position: { x: betaPoint.x, y: betaPoint.y },
    force: true,
  });
  await waitForGraphClickDispatch(page);
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fixtures.alpha)}\\.md$`));

  const selectedDoc = page.getByLabel('Selected graph item', { exact: true });
  await expect(selectedDoc).toBeVisible();
  await expect(selectedDoc).toContainText('Beta');

  await getGraphSurface(page).click({
    position: { x: linkPoint.x, y: linkPoint.y },
    force: true,
  });
  await expect(selectedDoc).toHaveCount(0);
});

test('fullscreen graph clicking the selected node toggles selection off', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha, fullscreen: true });
  await waitForGraphNode(page, fixtures.betaPath);
  await waitForGraphNodeClickPoint(page, fixtures.betaPath);
  await waitForGraphSimulationSettled(page);

  const betaPoint = await getGraphNodeClickPoint(page, fixtures.betaPath);
  expect(betaPoint).not.toBeNull();
  if (!betaPoint) {
    throw new Error('Expected beta click point to be available');
  }

  await getGraphSurface(page).click({
    position: { x: betaPoint.x, y: betaPoint.y },
    force: true,
  });

  const selectedDoc = page.getByLabel('Selected graph item', { exact: true });
  await expect(selectedDoc).toBeVisible();

  await getGraphSurface(page).click({
    position: { x: betaPoint.x, y: betaPoint.y },
    force: true,
  });
  await expect(selectedDoc).toHaveCount(0);
});

test('fullscreen graph external nodes use the same selection affordance', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha, fullscreen: true });
  await page.getByLabel('Show external URL nodes').click();
  expect(await clickGraphExternal(page, 'https://example.com/docs')).toBe(true);

  const selectedNode = page.getByLabel('Selected graph item', { exact: true });
  await expect(selectedNode).toBeVisible();
  await expect(selectedNode).toContainText('Example Docs');
  await expect(selectedNode).toContainText('https://example.com/docs');
  await expect(selectedNode.getByRole('button', { name: 'Open link' })).toBeVisible();
  await answerExampleSite(page);
  const popup = page.waitForEvent('popup');
  await selectedNode.getByRole('button', { name: 'Open link' }).click();
  await expect(await popup).toHaveURL('https://example.com/docs');
  await expect(getExpandedGraphIndicator(page)).toBeVisible();
  await expect(selectedNode).toContainText('https://example.com/docs');
  await expect(selectedNode.getByRole('button', { name: 'Open link' })).toBeFocused();
});

test('fullscreen graph selection clears when switching modes', async ({ page, api, baseURL }) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha, fullscreen: true });
  await waitForGraphNode(page, fixtures.betaPath);

  expect(await clickGraphDoc(page, fixtures.betaPath)).toBe(true);
  const selectedDoc = page.getByLabel('Selected graph item', { exact: true });
  await expect(selectedDoc).toBeVisible();

  await page.getByRole('button', { name: 'Orphans', exact: true }).click();
  await expect(selectedDoc).toHaveCount(0);

  await page.getByRole('button', { name: 'Explore', exact: true }).click();
  await waitForGraphNode(page, fixtures.betaPath);
  await expect(selectedDoc).toHaveCount(0);
});

test('fullscreen graph selection clears after exiting fullscreen', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha, fullscreen: true });
  await waitForGraphNode(page, fixtures.betaPath);

  expect(await clickGraphDoc(page, fixtures.betaPath)).toBe(true);
  const selectedDoc = page.getByLabel('Selected graph item', { exact: true });
  await expect(selectedDoc).toBeVisible();

  await page.getByLabel('Collapse graph').click();
  await expect(getExpandedGraphIndicator(page)).toHaveCount(0);

  await page.getByLabel('Expand graph').click();
  await expect(getExpandedGraphIndicator(page)).toBeVisible();
  await expect(selectedDoc).toHaveCount(0);
});

test('docked graph clicks still navigate immediately with anchor-preserving hashes', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha });
  await waitForGraphNode(page, fixtures.betaPath);
  await waitForGraphSimulationSettled(page);
  const point = await hoverGraphNodeWithTooltip(page, fixtures.betaPath, 'Beta');
  await getGraphSurface(page).click({ position: point });
  await waitForGraphClickDispatch(page);
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fixtures.beta)}\\.md#deep-link$`));
});

async function fetchLinkGraphNodes(baseURL: string) {
  const response = await fetch(`${baseURL}/v1/brains/local/links/graph`, {
    headers: { 'openknowledge-connection-type': 'browser' },
  });
  expect(response.ok).toBe(true);
  return LinkGraphSuccessSchema.parse(await response.json()).nodes;
}

function resolvedDocumentNode(nodes: readonly LinkGraphNode[], documentPath: string) {
  return nodes.find(
    (node): node is LinkGraphResolvedDocumentNode =>
      node.kind === 'document' && node.target === `${documentPath}.md`,
  );
}

function nodeIdentity(node: LinkGraphNode) {
  if (node.kind === 'unknown') return node;
  return {
    key: node.key,
    title: node.kind === 'external' || node.kind === 'document' ? node.title : null,
  };
}

async function hoverGraphNode(page: Page, nodeKey: string) {
  const point = await getGraphNodeClickPoint(page, nodeKey);
  if (!point) throw new Error(`Expected a hover point for graph node ${nodeKey}`);
  const surface = getGraphSurface(page);
  await surface.hover({ position: { x: 5, y: 5 }, force: true });
  await expect(page.locator('.float-tooltip-kap')).toBeHidden({ timeout: 1_000 });
  await surface.hover({ position: point, force: true });
  return point;
}

async function watchGraphSimulation(page: Page) {
  return page.evaluateHandle(() => {
    let reheated = false;
    let frame = requestAnimationFrame(sample);
    function sample() {
      if (window.__graphHarness?.isSimulationSettled() === false) reheated = true;
      frame = requestAnimationFrame(sample);
    }
    return () => {
      cancelAnimationFrame(frame);
      return reheated;
    };
  });
}

async function hoverGraphNodeWithTooltip(
  page: Page,
  nodeKey: string,
  text: string,
): Promise<{ x: number; y: number }> {
  let point: { x: number; y: number } | null = null;
  await expect(async () => {
    const hovered = await hoverGraphNode(page, nodeKey);
    await expect(page.locator('.float-tooltip-kap')).toContainText(text, { timeout: 1_000 });
    await expect(getGraphSurface(page).locator('canvas').first()).toHaveCSS('cursor', 'pointer');
    await settleFrames(page);
    expect(await getGraphNodeClickPoint(page, nodeKey)).toEqual(hovered);
    point = hovered;
  }).toPass({ timeout: 15_000 });
  if (!point) throw new Error(`Expected a stable hover point for graph node ${nodeKey}`);
  return point;
}

async function expectGraphNodeTooltipText(page: Page, nodeKey: string, text: string) {
  const tooltip = page.locator('.float-tooltip-kap');
  await expect(async () => {
    await hoverGraphNode(page, nodeKey);
    await expect(tooltip).toHaveText(text, { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await expect(tooltip.locator('*')).toHaveCount(0);
}

test('graph node tooltips show a markup document title as text', async ({
  page,
  api,
  workerServer,
}) => {
  const { baseURL } = workerServer;
  const fixtures = await seedGraphFixtures(api, baseURL);
  const title = `<i>Zeta ${fixtures.suffix}</i>`;
  await api.replaceDoc(fixtures.zeta, `# ${title}\n\n[[${fixtures.beta}]]`);
  await expect
    .poll(
      async () => resolvedDocumentNode(await fetchLinkGraphNodes(baseURL), fixtures.zeta)?.title,
      { timeout: 10_000, intervals: [200, 500, 1000] },
    )
    .toBe(title);

  await openGraph(page, { documentPath: fixtures.alpha, fullscreen: true });
  await waitForGraphNode(page, fixtures.zetaPath);
  await waitForGraphSimulationSettled(page);

  await expectGraphNodeTooltipText(page, fixtures.zetaPath, title);
});

test('graph external node tooltips show a markup URL as text', async ({
  page,
  api,
  workerServer,
}) => {
  const { baseURL } = workerServer;
  const fixtures = await seedGraphFixtures(api, baseURL);
  const url = `https://example.com/${fixtures.suffix}<i>docs</i>`;
  await api.replaceDoc(fixtures.alpha, `# Alpha\n\n[[${fixtures.beta}]]\n\n[Example](${url})`);
  await expect
    .poll(
      async () =>
        (await fetchLinkGraphNodes(baseURL)).some(
          (node) => node.kind === 'external' && node.url === url,
        ),
      { timeout: 10_000, intervals: [200, 500, 1000] },
    )
    .toBe(true);

  await openGraph(page, { documentPath: fixtures.alpha, fullscreen: true });
  await page.getByLabel('Show external URL nodes').click();
  await waitForGraphNodeClickPoint(page, url);
  await waitForGraphSimulationSettled(page);

  await expectGraphNodeTooltipText(page, url, url);
});

test('open graph refreshes document metadata without moving its nodes', async ({
  page,
  api,
  workerServer,
}) => {
  const alpha = 'graph-metadata-alpha';
  const beta = 'graph-metadata-beta';
  const alphaPath = testDocumentPath(alpha);
  const betaPath = testDocumentPath(beta);
  await api.seedDocs([
    { name: alphaPath, markdown: '# Alpha\n\n[[graph-metadata-beta]]\n' },
    {
      name: betaPath,
      markdown:
        '---\ncluster: retrieval\ncategory: concept\ntags: [search, vectors]\n---\n\n# Beta\n',
    },
  ]);

  const waitForGraphResponse = (value: Record<string, string | string[]>) =>
    page.waitForResponse(async (response) => {
      if (!response.ok() || !new URL(response.url()).pathname.endsWith('/links/graph'))
        return false;
      const graph = LinkGraphSuccessSchema.parse(await response.json());
      const node = resolvedDocumentNode(graph.nodes, beta);
      return (
        node !== undefined &&
        Object.entries(value).every(
          ([key, expected]) => JSON.stringify(node[key]) === JSON.stringify(expected),
        )
      );
    });

  const initialResponse = waitForGraphResponse({
    cluster: 'retrieval',
    category: 'concept',
    tags: ['search', 'vectors'],
  });
  await openGraph(page, { documentPath: alpha });
  const initial = LinkGraphSuccessSchema.parse(await (await initialResponse).json());
  const documents = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: workerServer.baseURL,
    validation: 'except-outputs',
  }).brains.documents;
  const { id: betaId } = await documents.lookup({ brainId: LOCAL_BRAIN_ALIAS, path: betaPath });
  const properties = documents.content.frontmatter;
  await waitForGraphNode(page, betaPath);
  await waitForGraphSimulationSettled(page);
  expect(await getGraphNodeVisualState(page, betaPath)).toBe('default');
  const canvas = getGraphSurface(page).locator('canvas:visible');
  const originalCanvas = await canvas.elementHandle();

  const tooltip = page.locator('.float-tooltip-kap');
  const legend = page.getByText('Clusters', { exact: true }).locator('..');
  const inspectNode = async (expectedText: string) => {
    await expect(async () => {
      await hoverGraphNode(page, betaPath);
      await expect(tooltip).toContainText(expectedText, { timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    const point = await getGraphNodeClickPoint(page, betaPath);
    if (!point) throw new Error('Expected the linked document on the graph canvas');
    const fill = await canvas.evaluate((element, point) => {
      if (!(element instanceof HTMLCanvasElement)) throw new Error('Expected a graph canvas');
      const context = element.getContext('2d');
      if (!context) throw new Error('Expected a 2D drawing context');
      return Array.from(
        context.getImageData(
          Math.round((point.x * element.width) / element.clientWidth),
          Math.round((point.y * element.height) / element.clientHeight),
          1,
          1,
        ).data,
      );
    }, point);
    return { point, fill };
  };

  const before = await inspectNode('cluster: retrieval');
  const activeNodePosition = await getGraphNodeClickPoint(page, alphaPath);
  expect(activeNodePosition).not.toBeNull();
  await expect(tooltip).toContainText('category: concept');
  await expect(tooltip).toContainText('tags: search, vectors');
  await expect(legend).toContainText('retrieval');

  const stopWatchingSimulation = await watchGraphSimulation(page);

  const edits = [
    {
      field: 'cluster',
      expected: 'cluster: planning',
      value: 'planning',
    },
    {
      field: 'category',
      expected: 'category: method',
      value: 'method',
    },
    {
      field: 'tags',
      expected: 'tags: dense, embedding',
      value: ['dense', 'embedding'],
    },
  ];

  let lastFill = before.fill;
  for (const edit of edits) {
    await test.step(`${edit.field}-only edit`, async () => {
      const patch = { [edit.field]: edit.value };
      const [response] = await Promise.all([
        waitForGraphResponse(patch),
        properties.patch({ brainId: LOCAL_BRAIN_ALIAS, documentId: betaId, set: patch }),
      ]);
      const refreshed = LinkGraphSuccessSchema.parse(await response.json());
      expect(refreshed.links).toEqual(initial.links);
      expect(refreshed.nodes.map(nodeIdentity)).toEqual(initial.nodes.map(nodeIdentity));

      await waitForGraphSimulationSettled(page);
      const actual = await inspectNode(edit.expected);
      await expect(legend).toContainText('planning');
      await expect(legend).not.toContainText('retrieval');
      if (edit.field === 'cluster') expect(actual.fill).not.toEqual(lastFill);
      else expect(actual.fill).toEqual(lastFill);
      lastFill = actual.fill;
      expect(actual.point).toEqual(before.point);
      expect(await getGraphNodeClickPoint(page, alphaPath)).toEqual(activeNodePosition);
      expect(await originalCanvas.evaluate((element) => element.isConnected)).toBe(true);
    });
  }
  expect(await stopWatchingSimulation.evaluate((stop) => stop())).toBe(false);
});

test('fullscreen folder selection describes and opens its overview', async ({ page, api }) => {
  const suffix = randomUUID().slice(0, 8);
  const source = `folder-source-${suffix}`;
  const folder = `folder-target-${suffix}`;
  await api.seedDocs([
    { name: source, markdown: `# Source\n\n[[${folder}]]` },
    { name: `${folder}/child`, markdown: '# Child' },
  ]);
  await openGraph(page, { documentPath: source, fullscreen: true });
  await waitForGraphNodeClickPoint(page, folder);
  await waitForGraphSimulationSettled(page);
  const point = await hoverGraphNodeWithTooltip(page, folder, 'Open folder overview');
  await getGraphSurface(page).click({ position: point });
  const selected = page.getByLabel('Selected graph item', { exact: true });
  await expect(selected.getByText('Folder', { exact: true })).toBeVisible();
  await expect(selected).toContainText('Open folder overview');
  await expect(selected).not.toContainText('this document');
  await waitForGraphClickDispatch(page);
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(source)}\\.md$`));
  await selected.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(getExpandedGraphIndicator(page)).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(folder)}/?$`));
});

for (const mode of ['docked', 'fullscreen', 'after-hubs', 'hidden-skills'] as const) {
  const surface = {
    docked: 'docked graph',
    fullscreen: 'fullscreen graph',
    'after-hubs': 'docked graph after Hubs',
    'hidden-skills': 'docked graph with hidden skill nodes',
  }[mode];
  test(`${surface} missing-node pointer clicks offer creation before navigation`, async ({
    page,
    api,
    workerServer,
  }, testInfo) => {
    const suffix = randomUUID().slice(0, 8);
    const source = `graph-source-${suffix}`;
    const skillName = `graph-missing-${suffix}`;
    const fromCard = `.agents/skills/${skillName}/references/from-card`;
    const missing =
      mode === 'hidden-skills'
        ? `.agents/skills/${skillName}/references/missing`
        : `graph-missing-${suffix}`;
    await api.seedDocs([
      {
        name: source,
        markdown: `# Source\n\n[[${missing}]]${mode === 'hidden-skills' ? `\n\n[[${fromCard}]]` : ''}`,
      },
    ]);
    try {
      if (mode === 'hidden-skills') {
        await createBrainSkill(workerServer.baseURL, skillName, '# Graph skill');
      }
      await openGraph(page, { documentPath: source, fullscreen: mode !== 'docked' });
      if (mode === 'after-hubs' || mode === 'hidden-skills') {
        if (mode === 'after-hubs') {
          await page.getByRole('button', { name: 'Hubs', exact: true }).click();
        } else {
          await waitForGraphNodeClickPoint(page, `.agents/skills/${skillName}/SKILL.md`);
          await page.getByLabel('Hide skill nodes', { exact: true }).click();
          await waitForGraphSimulationSettled(page);
          const sourcePoint = await hoverGraphNodeWithTooltip(
            page,
            testDocumentPath(source),
            'Source',
          );
          const stopWatching = await watchGraphSimulation(page);
          await getGraphSurface(page).click({ position: sourcePoint });
          await expect(page.getByLabel('Selected graph item', { exact: true })).toBeVisible();
          await waitForGraphClickDispatch(page);
          await getGraphSurface(page).click({ position: { x: 5, y: 5 } });
          await expect(page.getByLabel('Selected graph item', { exact: true })).toHaveCount(0);
          await waitForGraphClickDispatch(page);
          expect
            .soft(
              await stopWatching.evaluate((stop) => stop()),
              'Selecting and clearing a visible node must not reheat a graph with hidden skills',
            )
            .toBe(false);
        }
        await page.getByLabel('Collapse graph', { exact: true }).click();
      }
      await waitForGraphNodeClickPoint(page, missing);
      await waitForGraphSimulationSettled(page);
      const point = await hoverGraphNodeWithTooltip(page, missing, 'Broken link');
      await page.screenshot({ path: testInfo.outputPath('before-click.png') });
      await getGraphSurface(page).click({ position: point });
      const selected = page.getByLabel('Selected graph item', { exact: true });
      await expect(selected).toBeVisible();
      await expect(
        page.getByRole(mode === 'fullscreen' ? 'status' : 'group', {
          name: 'Selected graph item',
          exact: true,
        }),
      ).toBeVisible();
      await expect(selected).toContainText(missing);
      if (mode !== 'fullscreen') {
        await expect(
          selected.getByRole('button', { name: 'Create page', exact: true }),
        ).toHaveAccessibleDescription(missing);
      }
      await expect(getExpandedGraphIndicator(page)).toHaveCount(mode === 'fullscreen' ? 1 : 0);
      await waitForGraphClickDispatch(page);
      await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(source)}\\.md$`));
      await page.screenshot({ path: testInfo.outputPath('create-first.png') });
      if (mode === 'after-hubs') {
        await page.getByLabel('Expand graph', { exact: true }).click();
        await expect(page.getByText('Top linked pages and folders', { exact: true })).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath('restored-hubs.png') });
        await page.getByLabel('Collapse graph', { exact: true }).click();
        await waitForGraphSimulationSettled(page);
        const missingPoint = await hoverGraphNodeWithTooltip(page, missing, 'Broken link');
        await getGraphSurface(page).click({ position: missingPoint });
        await expect(
          selected.getByRole('button', { name: 'Create page', exact: true }),
        ).toBeVisible();
      }
      if (mode === 'hidden-skills') {
        await expect(
          selected.getByRole('button', { name: 'Create page', exact: true }),
        ).toBeVisible();
        await page.getByLabel('Expand graph', { exact: true }).click();
        await expect(page.getByLabel('Show skill nodes', { exact: true })).toBeVisible();
        await waitForGraphNodeClickPoint(page, missing);
        await writeBrainSkillFile(
          workerServer.baseURL,
          skillName,
          'references/missing.md',
          '# Created reference',
        );
        await expect(selected.getByRole('button', { name: 'Open', exact: true })).toBeVisible();
        await waitForGraphNodeClickPoint(page, testDocumentPath(missing));
        await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(source)}\\.md$`));
        await test.step('Create and open a revealed skill reference', async () => {
          await page.getByLabel('Collapse graph', { exact: true }).click();
          await waitForGraphSimulationSettled(page);
          const fromCardPoint = await hoverGraphNodeWithTooltip(page, fromCard, 'Broken link');
          await getGraphSurface(page).click({ position: fromCardPoint });
          await selected.getByRole('button', { name: 'Create page', exact: true }).click();
          await expect(getExpandedGraphIndicator(page)).toHaveCount(0);
          await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fromCard)}\\.md$`));
          const updated = await writeBrainSkillFile(
            workerServer.baseURL,
            skillName,
            'references/from-card.md',
            '# Created from graph',
          );
          expect(updated.created).toBe(false);
          await expect(
            page
              .locator('.ProseMirror:not(.composer-prosemirror)')
              .filter({ hasText: 'Created from graph' }),
          ).toBeVisible();
        });
        await page.reload();
        await openGraph(page, { documentPath: source, fullscreen: true });
        await expect(page.getByLabel('Show skill nodes', { exact: true })).toBeVisible();
        await waitForGraphNodeClickPoint(page, testDocumentPath(source));
        await expect.poll(() => getGraphNodeClickPoint(page, testDocumentPath(missing))).toBeNull();
        return;
      }
      await selected.getByRole('button', { name: 'Create page', exact: true }).click();
      await expect(getExpandedGraphIndicator(page)).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(missing)}\\.md$`));
      await expect(
        page.getByRole('treeitem', { name: `${missing}.md`, exact: true }),
      ).toBeVisible();
    } finally {
      if (mode === 'hidden-skills') await deleteBrainSkill(workerServer.baseURL, skillName);
    }
  });
}

async function waitForGraphClickDispatch(page: Page) {
  await settleFrames(page);
}

test('docked graph external pointer clicks open the link once', async ({ page, api, baseURL }) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha });
  await page.getByLabel('Show external URL nodes', { exact: true }).click();
  await waitForGraphSimulationSettled(page);
  const point = await hoverGraphNodeWithTooltip(
    page,
    'https://example.com/docs',
    'https://example.com/docs',
  );
  await answerExampleSite(page);
  const opens = await page.evaluateHandle(() => {
    const urls: string[] = [];
    const open = window.open.bind(window);
    window.open = (...args) => {
      urls.push(String(args[0]));
      return open(...args);
    };
    return urls;
  });
  const popup = page.waitForEvent('popup');
  await getGraphSurface(page).click({ position: point });
  await waitForGraphClickDispatch(page);
  expect(await opens.jsonValue()).toEqual(['https://example.com/docs']);
  await expect(await popup).toHaveURL('https://example.com/docs');
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fixtures.alpha)}\\.md$`));
});

test('docked missing-node creation can be dismissed without opening the target', async ({
  page,
  api,
}) => {
  const missing = `graph-dismiss-${randomUUID().slice(0, 8)}`;
  const source = `${missing}-source`;
  await api.seedDocs([{ name: source, markdown: `# Source\n\n[[${missing}]]` }]);
  await openGraph(page, { documentPath: source });
  const selected = page.getByLabel('Selected graph item', { exact: true });
  for (const dismissal of ['button', 'escape', 'background'] as const) {
    await waitForGraphSimulationSettled(page);
    const point = await hoverGraphNodeWithTooltip(page, missing, 'Broken link');
    await getGraphSurface(page).click({ position: point });
    await expect(selected.getByRole('button', { name: 'Create page', exact: true })).toBeVisible();
    await expect(getExpandedGraphIndicator(page)).toHaveCount(0);
    if (dismissal === 'button')
      await selected.getByRole('button', { name: 'Dismiss', exact: true }).click();
    else if (dismissal === 'escape') {
      await expect(
        selected.getByRole('button', { name: 'Create page', exact: true }),
      ).toBeFocused();
      await page.keyboard.press('Escape');
    } else await getGraphSurface(page).click({ position: { x: 5, y: 5 } });
    await expect(selected).toHaveCount(0);
    if (dismissal !== 'background') {
      await expect(page.getByLabel('Expand graph', { exact: true })).toBeFocused();
    }
    await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(source)}\\.md$`));
    await expect(getExpandedGraphIndicator(page)).toHaveCount(0);
    await expect(page.getByRole('treeitem', { name: `${missing}.md`, exact: true })).toHaveCount(0);
  }
});

test('docked creation failure keeps the compact card and supports retry', async ({ page, api }) => {
  const missing = `graph-retry-${randomUUID().slice(0, 8)}`;
  const source = `${missing}-source`;
  await api.seedDocs([{ name: source, markdown: `# Source\n\n[[${missing}]]` }]);
  await openGraph(page, { documentPath: source });
  await waitForGraphSimulationSettled(page);
  const point = await hoverGraphNodeWithTooltip(page, missing, 'Broken link');
  await getGraphSurface(page).click({ position: point });
  const selected = page.getByLabel('Selected graph item', { exact: true });
  const unrouteCreate = await routeBrainMutation(page, 'create-page', (route) =>
    route.abort('failed'),
  );
  await selected.getByRole('button', { name: 'Create page', exact: true }).click();
  const failure = page.getByText('Network error — please try again', { exact: true });
  await expect(failure).toBeVisible({ timeout: 30_000 });
  await expect(
    selected.getByRole('button', { name: 'Create page', exact: true }),
  ).not.toHaveAttribute('aria-disabled', 'true');
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(source)}\\.md$`));
  await expect(getExpandedGraphIndicator(page)).toHaveCount(0);
  await unrouteCreate();
  await page.getByRole('button', { name: 'Close toast', exact: true }).click();
  await expect(failure).toHaveCount(0);
  await selected.getByRole('button', { name: 'Create page', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(missing)}\\.md$`));
  await expect(page.getByRole('treeitem', { name: `${missing}.md`, exact: true })).toBeVisible();
});

for (const interruption of ['dismiss', 'navigate'] as const) {
  test(`${interruption} during compact creation prevents late navigation`, async ({
    page,
    api,
  }) => {
    const missing = `graph-late-${randomUUID().slice(0, 8)}`;
    const source = `${missing}-source`;
    const other = `${missing}-other`;
    await api.seedDocs([
      { name: source, markdown: `# Source\n\n[[${missing}]]` },
      { name: other, markdown: '# Other' },
    ]);
    await openGraph(page, { documentPath: source });
    await waitForGraphSimulationSettled(page);
    const point = await hoverGraphNodeWithTooltip(page, missing, 'Broken link');
    await getGraphSurface(page).click({ position: point });
    const selected = page.getByLabel('Selected graph item', { exact: true });
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const unrouteCreate = await routeBrainMutation(page, 'create-page', async (route) => {
      requested.resolve();
      await release.promise;
      const response = await route.fetch();
      await route.fulfill({ response });
    });
    try {
      await selected.getByRole('button', { name: 'Create page', exact: true }).click();
      await requested.promise;
      await expect(selected.locator('button[aria-busy="true"]')).toBeVisible();
      if (interruption === 'dismiss')
        await selected.getByRole('button', { name: 'Dismiss', exact: true }).click();
      else await page.getByRole('treeitem', { name: `${other}.md`, exact: true }).click();
      await expect(selected).toHaveCount(0);
      await page.getByLabel('Expand graph', { exact: true }).click();
      await waitForGraphNode(page, missing);
      await waitForGraphSimulationSettled(page);
      const pendingPoint = await hoverGraphNodeWithTooltip(page, missing, 'Broken link');
      await getGraphSurface(page).click({ position: pendingPoint });
      await expect(
        selected.getByRole('button', { name: 'Create page', exact: true }),
      ).toHaveAttribute('aria-busy', 'true');
      release.resolve();
      const open = selected.getByRole('button', { name: 'Open', exact: true });
      await expect(open).not.toHaveAttribute('aria-busy', 'true');
      await settleFrames(page);
      await expect(selected).toBeVisible();
      await expect(page).toHaveURL(
        new RegExp(`#/${escapeRegExp(interruption === 'dismiss' ? source : other)}\\.md$`),
      );
      await expect(getExpandedGraphIndicator(page)).toHaveCount(1);
    } finally {
      release.resolve();
      await unrouteCreate();
    }
  });
}

test('reclicking a compact missing node keeps its pending creation and open', async ({
  page,
  api,
}) => {
  const missing = `graph-reclick-${randomUUID().slice(0, 8)}`;
  const source = `${missing}-source`;
  await api.seedDocs([{ name: source, markdown: `# Source\n\n[[${missing}]]` }]);
  await openGraph(page, { documentPath: source });
  await waitForGraphSimulationSettled(page);
  const point = await hoverGraphNodeWithTooltip(page, missing, 'Broken link');
  await getGraphSurface(page).click({ position: point });
  const selected = page.getByLabel('Selected graph item', { exact: true });
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const unrouteCreate = await routeBrainMutation(page, 'create-page', async (route) => {
    requested.resolve();
    await release.promise;
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  try {
    await selected.getByRole('button', { name: 'Create page', exact: true }).click();
    await requested.promise;
    await expect(
      selected.getByRole('button', { name: 'Create page', exact: true }),
    ).toHaveAttribute('aria-busy', 'true');
    await expect(selected.getByRole('status')).toHaveText('Creating page');
    const samePoint = await hoverGraphNodeWithTooltip(page, missing, 'Broken link');
    await getGraphSurface(page).click({ position: samePoint });
    await expect(selected.getByRole('button', { name: 'Create page', exact: true })).toBeFocused();
    release.resolve();
    await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(missing)}\\.md$`));
    await expect(page.getByRole('treeitem', { name: `${missing}.md`, exact: true })).toBeVisible();
  } finally {
    release.resolve();
    await unrouteCreate();
  }
});

function chosenGraphItem(page: Page) {
  return getGraphSurface(page).getByRole('option', { selected: true });
}

async function tabIntoGraph(page: Page, from = page.getByRole('tab', { name: 'Graph' })) {
  const surface = getGraphSurface(page);
  await from.focus();
  await expect(async () => {
    await page.keyboard.press('Tab');
    await expect(surface).toBeFocused({ timeout: 250 });
  }).toPass({ timeout: 15_000 });
  return surface;
}

async function chooseGraphItem(page: Page, label: string) {
  const chosen = chosenGraphItem(page);
  for (let step = 0; (await chosen.textContent()) !== label; step += 1) {
    if (step >= Number(await chosen.getAttribute('aria-setsize'))) break;
    await page.keyboard.press('ArrowRight');
  }
  await expect(chosen).toHaveText(label);
}

async function openDockedGraphTab(page: Page, documentPath: string) {
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForFunction(() => Boolean(window.__activeProvider?.isSynced), null, {
    timeout: 15_000,
  });
  await page.getByRole('tab', { name: 'Graph' }).click();
  await expect(getGraphSurface(page)).toBeVisible();
}

async function openGraphWithHeldItems(page: Page, documentPath: string) {
  const held = Promise.withResolvers<void>();
  await page.route(/\/links\/graph(\?|$)/, async (route) => {
    await held.promise;
    await route.continue();
  });
  await openDockedGraphTab(page, documentPath);
  return held;
}

test('Tab reaches the docked graph and chooses its first item, the arrow keys move between the items, and Enter opens a web node', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha });
  await page.getByLabel('Show external URL nodes', { exact: true }).click();
  await waitForGraphNodeClickPoint(page, 'https://example.com/docs');

  const surface = await tabIntoGraph(page);
  const chosen = chosenGraphItem(page);
  await expect(chosen).toHaveAttribute('aria-posinset', '1');
  expect(await surface.getAttribute('aria-describedby')).not.toBeNull();
  const first = await chosen.getAttribute('id');
  await expect(surface).toHaveAttribute('aria-activedescendant', first ?? '');

  const size = Number(await chosen.getAttribute('aria-setsize'));
  const visited = new Set([first]);
  for (let position = 2; position <= size; position += 1) {
    await page.keyboard.press('ArrowRight');
    await expect(chosen).toHaveAttribute('aria-posinset', String(position));
    visited.add(await chosen.getAttribute('id'));
  }
  expect(visited.size).toBe(size);
  await page.keyboard.press('ArrowRight');
  await expect(chosen).toHaveAttribute('id', first ?? '');

  await page.keyboard.press('ArrowRight');
  await expect(chosen).toHaveAttribute('aria-posinset', '2');
  const second = await chosen.getAttribute('id');
  expect(second).not.toBe(first);
  await expect(surface).toHaveAttribute('aria-activedescendant', second ?? '');

  await page.keyboard.press('ArrowLeft');
  await expect(chosen).toHaveAttribute('id', first ?? '');

  await chooseGraphItem(page, 'Example Docs');
  await answerExampleSite(page);
  const popup = page.waitForEvent('popup');
  await page.keyboard.press('Enter');
  await expect(await popup).toHaveURL('https://example.com/docs');
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fixtures.alpha)}\\.md$`));
});

test('Enter on a page chosen from the keyboard of the docked graph goes to that page, and Escape before it chooses nothing', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha });
  await waitForGraphNode(page, fixtures.betaPath);

  await tabIntoGraph(page);
  await expect(chosenGraphItem(page)).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(chosenGraphItem(page)).toHaveCount(0);
  await page.keyboard.press('Enter');
  await settleFrames(page);
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fixtures.alpha)}\\.md$`));

  await page.keyboard.press('ArrowRight');
  await chooseGraphItem(page, 'Beta');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fixtures.beta)}\\.md#deep-link$`));
});

test('Tab alone brings the first item of the docked graph to the middle of the graph, and so does each arrow key', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.zeta });
  await waitForGraphNode(page, fixtures.alphaPath);
  await waitForGraphSimulationSettled(page);
  const surface = getGraphSurface(page);
  const fromMiddle = async (documentPath: string) => {
    const box = await surface.boundingBox();
    const point = await getGraphNodeClickPoint(page, testDocumentPath(documentPath));
    if (box === null || point === null) return Number.POSITIVE_INFINITY;
    return Math.hypot(point.x - box.width / 2, point.y - box.height / 2);
  };
  expect(await fromMiddle(fixtures.alpha)).toBeGreaterThan(12);

  await tabIntoGraph(page);
  await expect(chosenGraphItem(page)).toHaveText('Alpha');
  await expect.poll(() => fromMiddle(fixtures.alpha), { timeout: 10_000 }).toBeLessThanOrEqual(12);
  expect(await fromMiddle(fixtures.beta)).toBeGreaterThan(12);

  await page.keyboard.press('ArrowRight');
  await expect(chosenGraphItem(page)).toHaveText('Beta');
  await expect.poll(() => fromMiddle(fixtures.beta), { timeout: 10_000 }).toBeLessThanOrEqual(12);
});

test('Tab into a docked graph that still loads chooses the first item once the items arrive', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  const held = await openGraphWithHeldItems(page, fixtures.alpha);

  const surface = await tabIntoGraph(page);
  await expect(page.getByRole('option')).toHaveCount(0);
  held.resolve();

  await expect(chosenGraphItem(page)).toHaveAttribute('aria-posinset', '1');
  await expect(surface).toBeFocused();
});

test('a pointer press on a docked graph that still loads ends the wait of Tab for the first item', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  const held = await openGraphWithHeldItems(page, fixtures.alpha);

  const surface = await tabIntoGraph(page);
  await surface.click({ position: { x: 5, y: 5 } });
  held.resolve();
  await waitForGraphNode(page, fixtures.betaPath);
  await settleFrames(page);

  await expect(surface).toBeFocused();
  await expect(page.getByRole('option')).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await expect(chosenGraphItem(page)).toHaveAttribute('aria-posinset', '1');
});

test('focus that a pointer press gives the docked graph chooses no item for the keyboard', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha });
  await waitForGraphNode(page, fixtures.betaPath);
  const surface = getGraphSurface(page);

  await surface.click({ position: { x: 5, y: 5 } });

  await expect(surface).toBeFocused();
  await expect(page.getByRole('option')).toHaveCount(0);
});

test('a middle click on another page of the docked graph leaves the open page where it is', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha });
  await waitForGraphNode(page, fixtures.betaPath);
  await waitForGraphSimulationSettled(page);
  const point = await hoverGraphNodeWithTooltip(page, fixtures.betaPath, 'Beta');

  await getGraphSurface(page).click({ position: point, button: 'middle' });
  await waitForGraphClickDispatch(page);

  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fixtures.alpha)}\\.md$`));
  expect(page.context().pages()).toHaveLength(1);
});

test('in the expanded graph Tab selects the first item, the arrow keys select the chosen item, and Enter on a selected page runs the action of its card', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha, fullscreen: true });
  await waitForGraphNode(page, fixtures.betaPath);

  await expect(page.getByLabel('Selected graph item', { exact: true })).toHaveCount(0);
  expect(await getGraphNodeVisualState(page, fixtures.alphaPath)).toBe('active');
  await tabIntoGraph(page, page.getByRole('button', { name: 'Explore', exact: true }));
  const selected = page.getByLabel('Selected graph item', { exact: true });
  await expect(chosenGraphItem(page)).toHaveText('Alpha');
  await expect(selected).toContainText(fixtures.alpha);
  expect(await getGraphNodeVisualState(page, fixtures.alphaPath)).toBe('active-selected');

  await chooseGraphItem(page, 'Beta');
  await expect(selected).toContainText(fixtures.beta);
  expect(await getGraphNodeVisualState(page, fixtures.betaPath)).toBe('selected');

  await page.keyboard.press('Enter');

  await expect(getExpandedGraphIndicator(page)).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fixtures.beta)}\\.md#deep-link$`));
});

test('an item of the expanded graph whose card closes is no longer the item that Enter opens', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha, fullscreen: true });
  await waitForGraphNode(page, fixtures.betaPath);
  expect(await clickGraphDoc(page, fixtures.betaPath)).toBe(true);
  await getGraphSurface(page).focus();
  await expect(chosenGraphItem(page)).toHaveText('Beta');

  expect(await clickGraphBackground(page)).toBe(true);
  await expect(page.getByRole('option')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await settleFrames(page);

  await expect(getExpandedGraphIndicator(page)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(fixtures.alpha)}\\.md$`));
});

test('Open link from the keyboard on a web node of the expanded graph keeps the graph expanded and keeps focus on Open link', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  await openGraph(page, { documentPath: fixtures.alpha, fullscreen: true });
  await page.getByLabel('Show external URL nodes').click();
  await waitForGraphNodeClickPoint(page, 'https://example.com/docs');
  await tabIntoGraph(page, page.getByRole('button', { name: 'Explore', exact: true }));
  await chooseGraphItem(page, 'Example Docs');
  const open = page
    .getByLabel('Selected graph item', { exact: true })
    .getByRole('button', { name: 'Open link' });
  await answerExampleSite(page);

  await open.focus();
  const popup = page.waitForEvent('popup');
  await page.keyboard.press('Enter');

  await expect(await popup).toHaveURL('https://example.com/docs');
  await expect(getExpandedGraphIndicator(page)).toBeVisible();
  await expect(open).toBeFocused();
});

test('an arrow key moves on from the docked item whose card shows, and closes that card', async ({
  page,
  api,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const source = `graph-source-${suffix}`;
  const missing = `graph-missing-${suffix}`;
  await api.seedDocs([{ name: source, markdown: `# Source\n\n[[${missing}]]` }]);
  await openGraph(page, { documentPath: source });
  await waitForGraphNodeClickPoint(page, missing);
  await waitForGraphSimulationSettled(page);
  const point = await hoverGraphNodeWithTooltip(page, missing, 'Broken link');
  await getGraphSurface(page).click({ position: point });
  const card = page.getByLabel('Selected graph item', { exact: true });
  await expect(card).toBeVisible();
  const chosen = chosenGraphItem(page);
  await expect(chosen).toHaveCount(1);
  const withCard = await chosen.getAttribute('id');

  await getGraphSurface(page).focus();
  await page.keyboard.press('ArrowRight');

  await expect(card).toHaveCount(0);
  await expect(chosen).not.toHaveAttribute('id', withCard ?? '');
});

test('a choice that waits for the items of a docked graph ends when an index rebuild replaces the list', async ({
  page,
  api,
  baseURL,
}) => {
  const fixtures = await seedGraphFixtures(api, baseURL ?? '');
  const first = Promise.withResolvers<void>();
  let rebuilt = false;
  await page.route(/\/links\/graph(\?|$)/, async (route) => {
    if (rebuilt) return route.continue();
    await first.promise;
    await route.fulfill({
      status: 503,
      json: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Project link index is building',
        data: { reason: 'index_building', retryAfterSeconds: 1 },
      },
    });
  });
  await openDockedGraphTab(page, fixtures.alpha);
  await tabIntoGraph(page);

  first.resolve();
  await expect(page.getByText('Preparing graph')).toBeVisible();
  rebuilt = true;
  await waitForGraphNode(page, fixtures.betaPath);
  await settleFrames(page);

  await expect(page.getByRole('option')).toHaveCount(0);
});
