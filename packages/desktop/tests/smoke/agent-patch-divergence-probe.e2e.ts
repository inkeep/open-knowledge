import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ElectronApplication } from '@playwright/test';
import {
  documentIdAt,
  patchDocumentAsAgent,
  writeDocumentAsAgent,
} from './_helpers/agent-document-edits';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import { PLATFORM_SKIP_REASON, PLATFORM_SUPPORTED, SMOKE_ENABLED } from './_helpers/platform-gate';
import { waitForEditorSelection } from './_helpers/settings-surface';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const YDOC_SETTLE_BUDGET_MS = 15_000;
const YDOC_POLL_INTERVAL_MS = 250;

type Variant = 'same-para' | 'diff-para' | 'mark-overlap' | 'burst';

interface ProbeOutcome {
  cherryPresent: boolean[];
  bananaAbsent: boolean[];
  raceFired: boolean[];
  readFailures: string[][];
  sawSuccessfulRead: boolean[];
  lastReadSucceeded: boolean[];
}

const HUMAN_SENTINEL = 'X';
const HUMAN_TYPED_COUNT = 8;
const AGENT_REPLACE = 'CHERRY';
const AGENT_FIND = 'BANANA';
const FIRST_PARAGRAPH = `${AGENT_FIND} is here in the first paragraph.`;
const SECOND_PARAGRAPH = 'Second paragraph for diff-para variant.';
const SEED_MARKDOWN = `# Probe\n\n${FIRST_PARAGRAPH}\n\n${SECOND_PARAGRAPH}\n`;
const SELECTION_SETTLE_MS = 3_000;
const BOLD_RUN_OVER_REPLACED_FIND = `**${FIRST_PARAGRAPH.replace(AGENT_FIND, AGENT_REPLACE)}${HUMAN_SENTINEL.repeat(HUMAN_TYPED_COUNT)}**`;

interface YDocRead {
  content: string;
  readFailure: string | null;
}

async function fetchYDocContent(origin: string, documentPath: string): Promise<YDocRead> {
  let res: Response;
  try {
    res = await fetch(
      `${origin}/v1/brains/local/documents/content?path=${encodeURIComponent(`${documentPath}.md`)}`,
      { headers: { 'openknowledge-connection-type': 'cli' } },
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { content: '', readFailure: `fetch rejected: ${detail}` };
  }
  const raw = await res.text().catch(() => null);
  if (raw === null) return { content: '', readFailure: `HTTP ${res.status}: body unreadable` };
  if (!res.ok) return { content: '', readFailure: `HTTP ${res.status}: ${raw.slice(0, 160)}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { content: '', readFailure: `unparsable JSON body: ${raw.slice(0, 160)}` };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { content: '', readFailure: `non-object JSON body: ${raw.slice(0, 160)}` };
  }
  const content = (parsed as { content?: unknown }).content;
  if (typeof content !== 'string') {
    return { content: '', readFailure: `no string content field: ${raw.slice(0, 160)}` };
  }
  return { content, readFailure: null };
}

interface SettleState {
  cherryPresent: boolean;
  bananaAbsent: boolean;
  humanXCount: number;
  settled: boolean;
}

function readSettleState(variant: Variant, content: string): SettleState {
  const cherryPresent = content.includes(AGENT_REPLACE);
  const bananaAbsent = !content.includes(AGENT_FIND);
  const humanXCount = content.split(HUMAN_SENTINEL).length - 1;
  const markSettled = variant !== 'mark-overlap' || content.includes(BOLD_RUN_OVER_REPLACED_FIND);
  return {
    cherryPresent,
    bananaAbsent,
    humanXCount,
    settled: cherryPresent && bananaAbsent && humanXCount >= 4 && markSettled,
  };
}

interface RaceResult {
  httpStatus: number;
  finalContent: string;
  settled: boolean;
  readFailures: string[];
  sawSuccessfulRead: boolean;
  lastReadSucceeded: boolean;
  cherryPresent: boolean;
  bananaAbsent: boolean;
  humanXCount: number;
  raceFired: boolean;
}

function seedRetryDelayMs(body: string): number {
  try {
    const parsed = JSON.parse(body) as { data?: { retryAfterSeconds?: unknown } };
    const seconds = Number(parsed.data?.retryAfterSeconds);
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds, 10) * 1000;
  } catch {}
  return 3_000;
}

async function seedProbeDocument(
  origin: string,
  documentPath: string,
  markdown: string,
): Promise<void> {
  const attempts = 5;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const seedRes = await writeDocumentAsAgent(
      origin,
      { path: `${documentPath}.md`, content: markdown, mode: 'replace' },
      { agentId: 'probe-seed', agentName: 'probe-seed' },
    );
    if (seedRes.ok) return;
    const body = await seedRes.text();
    if (seedRes.status === 409 && attempt < attempts - 1) {
      await wait(seedRetryDelayMs(body));
      continue;
    }
    throw new Error(`Seed write failed: ${seedRes.status} ${body}`);
  }
}

async function selectWholeParagraph(
  targetPara: import('@playwright/test').Locator,
  page: import('@playwright/test').Page,
  paragraph: string,
  timeoutMs = 30_000,
): Promise<void> {
  await expect(async () => {
    await targetPara.click({ clickCount: 3 });
    await waitForEditorSelection(page, paragraph, SELECTION_SETTLE_MS);
  }).toPass({ timeout: timeoutMs });
}

async function executeRace(opts: {
  page: import('@playwright/test').Page;
  origin: string;
  documentPath: string;
  variant: Variant;
  trial: number;
  randomizedStaggerMs?: number;
}): Promise<RaceResult> {
  const { page, origin, documentPath, variant, trial, randomizedStaggerMs } = opts;

  const seedContent = SEED_MARKDOWN;
  expect(seedContent).not.toContain(HUMAN_SENTINEL);
  expect(AGENT_REPLACE).not.toContain(HUMAN_SENTINEL);
  await seedProbeDocument(origin, documentPath, seedContent);
  const documentId = await documentIdAt(origin, `${documentPath}.md`);

  const editor = page.locator('.ProseMirror[contenteditable="true"]:not(.composer-prosemirror)');
  await editor.waitFor({ state: 'visible', timeout: 10_000 });
  await expect(editor).toContainText(FIRST_PARAGRAPH, {
    timeout: 10_000,
  });
  let targetPara: import('@playwright/test').Locator;
  if (variant === 'diff-para') {
    targetPara = page
      .locator('.ProseMirror[contenteditable="true"]:not(.composer-prosemirror) p')
      .filter({ hasText: SECOND_PARAGRAPH });
  } else {
    targetPara = page
      .locator('.ProseMirror[contenteditable="true"]:not(.composer-prosemirror) p')
      .filter({ hasText: AGENT_FIND });
  }
  await targetPara.click();
  await page.keyboard.press('End');

  if (variant === 'mark-overlap') {
    await selectWholeParagraph(targetPara, page, FIRST_PARAGRAPH);
    await page.keyboard.press('ControlOrMeta+B');
    await page.keyboard.press('End');
    await wait(150);
  }

  const humanText = HUMAN_SENTINEL.repeat(HUMAN_TYPED_COUNT);
  const typingDelay = variant === 'burst' ? 0 : 5;

  const agentPatchPromise = (): Promise<Response> =>
    patchDocumentAsAgent(
      origin,
      { documentId, find: AGENT_FIND, replace: AGENT_REPLACE },
      {
        agentId: trial < 5 ? `probe-${variant}-${trial}` : `probe-${variant}-pool-${trial % 5}`,
        agentName: 'probe',
      },
    );
  let httpStatus: number;
  let responseBody: string;
  if (randomizedStaggerMs !== undefined && randomizedStaggerMs > 0) {
    const firstHalf = humanText.slice(0, 4);
    const secondHalf = humanText.slice(4);
    await page.keyboard.type(firstHalf, { delay: typingDelay });
    await wait(randomizedStaggerMs);
    const [agentRes] = await Promise.all([
      agentPatchPromise(),
      page.keyboard.type(secondHalf, { delay: typingDelay }),
    ]);
    httpStatus = agentRes.status;
    responseBody = await agentRes.text();
  } else {
    const [agentRes] = await Promise.all([
      agentPatchPromise(),
      page.keyboard.type(humanText, { delay: typingDelay }),
    ]);
    httpStatus = agentRes.status;
    responseBody = await agentRes.text();
  }
  console.log(`[PROBE ${variant} trial ${trial}] response:`, { httpStatus, responseBody });

  let finalContent = '';
  const readFailures: string[] = [];
  let sawSuccessfulRead = false;
  let lastReadSucceeded = false;
  let cherryPresent = false;
  let bananaAbsent = false;
  let humanXCount = 0;
  const deadline = Date.now() + YDOC_SETTLE_BUDGET_MS;
  while (Date.now() < deadline) {
    const read = await fetchYDocContent(origin, documentPath);
    if (read.readFailure !== null) {
      readFailures.push(read.readFailure);
      lastReadSucceeded = false;
    } else {
      sawSuccessfulRead = true;
      lastReadSucceeded = true;
      finalContent = read.content;
      const settleState = readSettleState(variant, finalContent);
      cherryPresent = settleState.cherryPresent;
      bananaAbsent = settleState.bananaAbsent;
      humanXCount = settleState.humanXCount;
      if (settleState.settled) break;
    }
    await wait(YDOC_POLL_INTERVAL_MS);
  }

  const raceFired = lastReadSucceeded && httpStatus === 200 && !cherryPresent;
  return {
    httpStatus,
    finalContent,
    settled: lastReadSucceeded && readSettleState(variant, finalContent).settled,
    readFailures,
    sawSuccessfulRead,
    lastReadSucceeded,
    cherryPresent,
    bananaAbsent,
    humanXCount,
    raceFired,
  };
}

async function setupElectron(
  variantTag: string,
  captureStderrFor: SmokeFixtures['captureStderrFor'],
): Promise<{
  app: ElectronApplication;
  page: import('@playwright/test').Page;
  origin: string;
  documentPath: string;
  contentDir: string;
  userDataDir: string;
}> {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  const contentDir = mkdtempSync(join(tmpdir(), `ok-agent-patch-probe-${variantTag}-`));
  console.log(`[PROBE ${variantTag}] content root:`, {
    contentDir,
    realpathSync: realpathSync(contentDir),
    realpathSyncNative: realpathSync.native(contentDir),
    realpathAsync: await realpath(contentDir),
  });
  const userDataDir = mkdtempSync(join(tmpdir(), `ok-pw-userdata-${variantTag}-`));
  const tmpHome = mkdtempSync(join(tmpdir(), `ok-agent-patch-home-${variantTag}-`));
  const documentPath = `probe-${variantTag}-${randomUUID().slice(0, 8)}`;
  const docPath = storedDocumentPath(`${documentPath}.md`);
  const initialContent = SEED_MARKDOWN;

  writeFileSync(join(contentDir, docPath), initialContent);

  const app = await launchDesktopInHome(
    tmpHome,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDir}`],
      env: { NODE_ENV: 'production', ...pickedFoldersEnv(contentDir) },
      timeout: 30_000,
    }),
  );
  captureStderrFor(app, { home: tmpHome, cleanupDirs: [contentDir, userDataDir, tmpHome] });

  const page = await waitForWindowByMode(app, 'main');
  const { origin } = await openFolderInWindow(page, contentDir, docPath);
  await expect(
    page.locator('.ProseMirror[contenteditable="true"]:not(.composer-prosemirror)'),
  ).toContainText(AGENT_FIND, { timeout: 30_000 });

  const before = await fetchYDocContent(origin, documentPath);
  console.log(
    `[PROBE ${variantTag}] BEFORE — server Y.Doc len=${before.content.length}, includes ${AGENT_FIND}=${before.content.includes(AGENT_FIND)}, readFailure=${before.readFailure ?? 'none'}`,
  );
  expect(before.readFailure).toBeNull();
  expect(before.content).toContain(AGENT_FIND);

  return { app, page, origin, documentPath, contentDir, userDataDir };
}

test.describe('PRD-6666 — agent-patch divergence (production-built Electron)', () => {
  test('Variant A — human types in SAME paragraph as agent find target', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { page, origin, documentPath } = await setupElectron('A', captureStderrFor);

    const result = await executeRace({
      page,
      origin,
      documentPath,
      variant: 'same-para',
      trial: 0,
    });
    console.log('[PROBE A] result:', {
      httpStatus: result.httpStatus,
      readFailures: result.readFailures,
      sawSuccessfulRead: result.sawSuccessfulRead,
      lastReadSucceeded: result.lastReadSucceeded,
      cherryPresent: result.cherryPresent,
      bananaAbsent: result.bananaAbsent,
      humanXCount: result.humanXCount,
      raceFired: result.raceFired,
      finalLen: result.finalContent.length,
      preview: result.finalContent.slice(0, 200),
    });

    expect(result.sawSuccessfulRead).toBe(true);
    expect(result.lastReadSucceeded).toBe(true);
    expect(result.httpStatus).toBe(200);
    expect(result.cherryPresent).toBe(true);
    expect(result.bananaAbsent).toBe(true);
    expect(result.humanXCount).toBeGreaterThanOrEqual(4);
    expect(result.raceFired).toBe(false);
  });

  test('Variant B — human types in DIFFERENT paragraph (negative control)', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { page, origin, documentPath } = await setupElectron('B', captureStderrFor);

    const result = await executeRace({
      page,
      origin,
      documentPath,
      variant: 'diff-para',
      trial: 0,
    });
    console.log('[PROBE B] result:', {
      httpStatus: result.httpStatus,
      readFailures: result.readFailures,
      sawSuccessfulRead: result.sawSuccessfulRead,
      lastReadSucceeded: result.lastReadSucceeded,
      cherryPresent: result.cherryPresent,
      bananaAbsent: result.bananaAbsent,
      humanXCount: result.humanXCount,
      raceFired: result.raceFired,
      finalLen: result.finalContent.length,
      preview: result.finalContent.slice(0, 200),
    });

    expect(result.sawSuccessfulRead).toBe(true);
    expect(result.lastReadSucceeded).toBe(true);
    expect(result.httpStatus).toBe(200);
    expect(result.cherryPresent).toBe(true);
    expect(result.bananaAbsent).toBe(true);
    expect(result.humanXCount).toBeGreaterThanOrEqual(4);
    expect(result.raceFired).toBe(false);
  });

  test('Variant C — human applies BOLD mark overlapping agent find region', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { page, origin, documentPath } = await setupElectron('C', captureStderrFor);

    const result = await executeRace({
      page,
      origin,
      documentPath,
      variant: 'mark-overlap',
      trial: 0,
    });
    console.log('[PROBE C] result:', {
      httpStatus: result.httpStatus,
      readFailures: result.readFailures,
      sawSuccessfulRead: result.sawSuccessfulRead,
      lastReadSucceeded: result.lastReadSucceeded,
      cherryPresent: result.cherryPresent,
      bananaAbsent: result.bananaAbsent,
      humanXCount: result.humanXCount,
      raceFired: result.raceFired,
      finalLen: result.finalContent.length,
      preview: result.finalContent.slice(0, 200),
      expectedBoldRun: BOLD_RUN_OVER_REPLACED_FIND,
    });

    expect(result.sawSuccessfulRead).toBe(true);
    expect(result.lastReadSucceeded).toBe(true);
    expect(result.httpStatus).toBe(200);
    expect(result.cherryPresent).toBe(true);
    expect(result.bananaAbsent).toBe(true);
    expect(result.humanXCount).toBeGreaterThanOrEqual(4);
    expect(result.raceFired).toBe(false);
    expect(result.finalContent).toContain(BOLD_RUN_OVER_REPLACED_FIND);
  });

  test('Variant D — BURST typing (no keystroke delay) races agent-patch', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { page, origin, documentPath } = await setupElectron('D', captureStderrFor);

    const result = await executeRace({
      page,
      origin,
      documentPath,
      variant: 'burst',
      trial: 0,
    });
    console.log('[PROBE D] result:', {
      httpStatus: result.httpStatus,
      readFailures: result.readFailures,
      sawSuccessfulRead: result.sawSuccessfulRead,
      lastReadSucceeded: result.lastReadSucceeded,
      cherryPresent: result.cherryPresent,
      bananaAbsent: result.bananaAbsent,
      humanXCount: result.humanXCount,
      raceFired: result.raceFired,
      finalLen: result.finalContent.length,
      preview: result.finalContent.slice(0, 200),
    });

    expect(result.sawSuccessfulRead).toBe(true);
    expect(result.lastReadSucceeded).toBe(true);
    expect(result.httpStatus).toBe(200);
    expect(result.cherryPresent).toBe(true);
    expect(result.bananaAbsent).toBe(true);
    expect(result.humanXCount).toBeGreaterThanOrEqual(4);
    expect(result.raceFired).toBe(false);
  });

  test('Variant E — 100-trial randomized stagger race (same-paragraph)', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(15 * 60_000);
    const { page, origin, documentPath } = await setupElectron('E', captureStderrFor);

    const TRIALS = process.env.CI ? 25 : 100;
    const outcomes: ProbeOutcome = {
      cherryPresent: [],
      bananaAbsent: [],
      raceFired: [],
      readFailures: [],
      sawSuccessfulRead: [],
      lastReadSucceeded: [],
    };
    for (let trial = 0; trial < TRIALS; trial++) {
      const stagger = Math.floor(Math.random() * 10);
      const result = await executeRace({
        page,
        origin,
        documentPath,
        variant: 'same-para',
        trial,
        randomizedStaggerMs: stagger,
      });
      expect(result.httpStatus).toBe(200);
      outcomes.cherryPresent.push(result.cherryPresent);
      outcomes.bananaAbsent.push(result.bananaAbsent);
      outcomes.raceFired.push(result.raceFired);
      outcomes.readFailures.push(result.readFailures);
      outcomes.sawSuccessfulRead.push(result.sawSuccessfulRead);
      outcomes.lastReadSucceeded.push(result.lastReadSucceeded);

      if (!result.settled || !result.sawSuccessfulRead || result.raceFired) {
        console.log(`[PROBE E trial ${trial}] ANOMALY — stagger=${stagger}ms:`, {
          httpStatus: result.httpStatus,
          sawSuccessfulRead: result.sawSuccessfulRead,
          lastReadSucceeded: result.lastReadSucceeded,
          raceFired: result.raceFired,
          cherryPresent: result.cherryPresent,
          bananaAbsent: result.bananaAbsent,
          humanXCount: result.humanXCount,
          readFailures: result.readFailures,
          finalLen: result.finalContent.length,
          preview: result.finalContent.slice(0, 200),
        });
      }

      if (result.raceFired) {
        console.log(`[PROBE E trial ${trial}] RACE FIRED — stagger=${stagger}ms:`, {
          httpStatus: result.httpStatus,
          finalContent: result.finalContent,
        });
        break;
      }
      if ((trial + 1) % 10 === 0) {
        console.log(`[PROBE E] ${trial + 1}/${TRIALS} trials complete; no race fired so far.`);
      }
    }

    const readFailures = outcomes.readFailures.flat();
    const trialsWithoutARead = outcomes.sawSuccessfulRead.filter((seen) => !seen).length;
    const trialsEndingOnAFailedRead = outcomes.lastReadSucceeded.filter((ok) => !ok).length;
    const raceCount = outcomes.raceFired.filter(Boolean).length;
    const cherryMissedCount = outcomes.cherryPresent.filter((c) => !c).length;
    const bananaPresentCount = outcomes.bananaAbsent.filter((a) => !a).length;
    console.log('[PROBE E] aggregate:', {
      totalTrials: outcomes.raceFired.length,
      raceFiredCount: raceCount,
      cherryMissedCount,
      bananaPresentCount,
      trialsWithoutARead,
      trialsEndingOnAFailedRead,
      readFailures,
    });

    expect(trialsWithoutARead).toBe(0);
    expect(trialsEndingOnAFailedRead).toBe(0);
    expect(raceCount).toBe(0);
    expect(cherryMissedCount).toBe(0);
    expect(bananaPresentCount).toBe(0);
  });
});
