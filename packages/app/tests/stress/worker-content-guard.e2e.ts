import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acpCatalogBody,
  test as base,
  expect,
  isBrainMutationResponse,
  observeWorkerContentRequests,
  trackWorkerContent,
} from './_helpers';
import { deleteBrainSkill } from './_helpers/brain-skills.ts';
import { createNestedPlaywrightEnv } from './_helpers/port-ownership/nested-playwright-env.test-helper.ts';
import {
  runNestedPlaywright,
  specsOf,
} from './_helpers/port-ownership/nested-playwright-run.test-helper.ts';
import { PRODUCTION_SHELL_ENV } from './_helpers/production-shell-server.ts';
import { APP_PACKAGE_ROOT } from './_helpers/server-process.ts';

function publishProbeRecord(probeDir: string, name: string, body: string): void {
  const draft = join(probeDir, `${name}.${process.pid}.draft`);
  writeFileSync(draft, body);
  renameSync(draft, join(probeDir, name));
}

const test = base.extend({
  browser: [
    async ({ browser }, use) => {
      const newContext = browser.newContext;
      browser.newContext = async (options) => {
        const context = await newContext.call(browser, options);
        await context.route(
          (url) => url.pathname === '/v1/local/agents/catalog',
          (route) => route.fulfill({ json: acpCatalogBody([]) }),
        );
        return context;
      };
      try {
        await use(browser);
      } finally {
        browser.newContext = newContext;
      }
    },
    { scope: 'worker' },
  ],
});

test('the worker fixture reports each leftover on its writer after test cleanup', async ({
  workerServer,
}, testInfo) => {
  const createdSkillRoots = ['.agents', '.claude'].filter(
    (root) => !existsSync(join(workerServer.contentDir, root)),
  );
  const registryCacheDir = join(workerServer.contentDir, '.openknowledge/agents');
  rmSync(join(registryCacheDir, 'acp-registry-cache.json'), { force: true });
  if (existsSync(registryCacheDir) && readdirSync(registryCacheDir).length === 0) {
    rmdirSync(registryCacheDir);
  }
  try {
    const run = await runNestedPlaywright({
      args: ['--config', 'tests/stress/_helpers/content-guard-cases/cases.config.ts'],
      runDirPrefix: 'ok-content-guard-',
      env: (runDir) =>
        createNestedPlaywrightEnv({
          CI: '',
          OK_CONTENT_GUARD_REPORT: join(runDir, 'results.json'),
          OK_CONTENT_GUARD_SERVER: JSON.stringify({
            port: workerServer.port,
            baseURL: workerServer.baseURL,
            contentDir: workerServer.contentDir,
          }),
        }),
    });
    await testInfo.attach('content-guard-fixture-results', {
      body: JSON.stringify(run),
      contentType: 'application/json',
    });
    expect(run.report, run.transcript).toBeDefined();
    expect(run.report?.errors, run.transcript).toEqual([]);
    const results = specsOf(run.report?.suites ?? []).map((spec) => ({
      title: spec.title,
      attempts: spec.tests.flatMap((execution) =>
        execution.results.map((result) => ({
          status: result.status,
          messages: result.errors.map((error) => error.message),
        })),
      ),
    }));
    expect(results).toEqual([
      {
        title: 'a disk file removed by afterEach passes',
        attempts: [{ status: 'passed', messages: [] }],
      },
      {
        title: 'a shared ACP registry refresh is not worker content',
        attempts: [{ status: 'passed', messages: [] }],
      },
      { title: 'page API documents pass', attempts: [{ status: 'passed', messages: [] }] },
      { title: 'server content routes pass', attempts: [{ status: 'passed', messages: [] }] },
      {
        title: 'page API calls from Node and both Playwright clients pass',
        attempts: [{ status: 'passed', messages: [] }],
      },
      {
        title: 'unknown files beside the shared ACP cache fail at their writer',
        attempts: [
          {
            status: 'failed',
            messages: [
              expect.stringContaining(
                'Worker content leftovers: .openknowledge/agents/guard-unowned.txt.',
              ),
            ],
          },
        ],
      },
      {
        title: 'unremoved direct disk files fail at their writer',
        attempts: [
          {
            status: 'failed',
            messages: [
              expect.stringContaining(
                'Worker content leftovers: guard-api/page.md, guard-leftovers, guard-leftovers/extra.txt',
              ),
            ],
          },
        ],
      },
      {
        title: 'a direct write right after an observed request fails at its writer',
        attempts: [
          {
            status: 'failed',
            messages: [
              expect.stringContaining('Worker content leftovers: guard-window/after.txt.'),
            ],
          },
        ],
      },
    ]);
    expect(run.exitCode).toBe(1);
  } finally {
    await deleteBrainSkill(workerServer.baseURL, 'guard-route-skill');
    for (const path of [
      'guard-api',
      'guard-leftovers',
      'guard-routes',
      'guard-window',
      'guard-cleaned.md',
      '.openknowledge/agents/guard-unowned.txt',
      ...createdSkillRoots,
    ]) {
      rmSync(join(workerServer.contentDir, path), { recursive: true, force: true });
    }
  }
});

test('page creates preserve prior writes and credit late files across clients', async ({
  browser,
  page,
  request,
  workerServer,
}, testInfo) => {
  const observed = testInfo.outputPath('observed');
  mkdirSync(observed);
  const tracker = trackWorkerContent(observed);
  const folder = 'guard-attribution';
  mkdirSync(join(observed, folder));
  const clients = ['browser', 'node', 'page-request', 'request'];
  const prior = clients.map((client) => `${folder}/${client}.md`);
  for (const path of prior) writeFileSync(join(observed, path), '# Direct write\n');

  const serverRequestLog = testInfo.outputPath('observed-requests.jsonl');
  await page.goto('/');
  try {
    const observer = observeWorkerContentRequests({
      baseURL: workerServer.baseURL,
      browser,
      tracker,
      serverRequestLog,
    });
    try {
      observer.watchRequestContext(request);
      const route = '/v1/brains/local/documents';
      const headers = {
        'openknowledge-connection-type': 'browser',
        'content-type': 'application/json',
      };
      for (const prefix of [folder, `${folder}/late`]) {
        const data = (client: string) => ({ path: `${prefix}/${client}.md`, content: '' });
        const post = (client: string) => ({
          method: 'POST',
          headers,
          body: JSON.stringify(data(client)),
        });
        const node = await fetch(new URL(route, workerServer.baseURL), post('node'));
        expect(node.status).toBe(201);
        const context = await page.request.post(route, { headers, data: data('page-request') });
        expect(context.status()).toBe(201);
        const standalone = await request.post(route, { headers, data: data('request') });
        expect(standalone.status()).toBe(201);
        const browserRequestId = randomUUID();
        appendFileSync(
          serverRequestLog,
          `${JSON.stringify({ id: browserRequestId, method: 'POST', path: route, before: [...tracker.snapshot()] })}\n`,
        );
        const browserPost = post('browser');
        const [, browserAnswer] = await Promise.all([
          page.waitForResponse(isBrainMutationResponse('create-page')),
          page.evaluate(
            async ({ route, init }) => {
              const answer = await fetch(route, init);
              const body: { document?: { path?: string } } = await answer.json();
              return { status: answer.status, stored: body.document?.path };
            },
            {
              route,
              init: {
                ...browserPost,
                headers: { ...browserPost.headers, 'x-request-id': browserRequestId },
              },
            },
          ),
        ]);
        expect(browserAnswer).toEqual({ status: 201, stored: `${prefix}/browser.md` });
        appendFileSync(
          serverRequestLog,
          `${JSON.stringify({ id: browserRequestId, stored: browserAnswer.stored })}\n`,
        );
      }
    } finally {
      await observer.dispose();
    }
    expect(observer.failures()).toEqual([]);
    await expect(await request.post('/api/test-settle')).toBeOK();
    mkdirSync(join(observed, folder, 'late'));
    for (const client of clients) {
      const path = `${folder}/late/${client}.md`;
      copyFileSync(join(workerServer.contentDir, path), join(observed, path));
    }
    expect(tracker.check().leftovers).toEqual([folder, ...prior]);
  } finally {
    rmSync(join(workerServer.contentDir, folder), { recursive: true, force: true });
  }
});

const publicationTest = base.extend<object, { publicationProbe: { dir: string; preload: string } }>(
  {
    publicationProbe: [
      // biome-ignore lint/correctness/noEmptyPattern: Playwright requires fixture parameter destructuring.
      async ({}, use) => {
        const dir = mkdtempSync(join(tmpdir(), 'ok-guard-settle-'));
        const preload = join(dir, 'preload.mjs');
        writeFileSync(
          preload,
          `
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join, sep } from 'node:path';
const dir = process.env.OK_GUARD_PROBE_DIR;
const cliStart = process.argv[1]?.endsWith('/cli.mjs') && process.argv[2] === 'start';
if (dir !== undefined && cliStart) {
  fs.writeFileSync(join(dir, 'cli-launch.json'), JSON.stringify({
    argv: process.argv.slice(1), cwd: process.cwd(), pid: process.pid,
    sha256: createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'),
    node: process.version, platform: process.platform, arch: process.arch,
  }));
}
function deadline() { return Number(fs.readFileSync(join(dir, 'deadline'), 'utf8')); }
const readdir = fs.readdirSync;
const write = fsp.writeFile;
const timeout = globalThis.setTimeout;
const clear = globalThis.clearTimeout;
const emit = http.Server.prototype.emit;
const stores = new Map();
let unrelatedTimer;
const unrelatedCallback = () => {};
function debounceUnrelated() {
  globalThis.clearTimeout(unrelatedTimer);
  unrelatedTimer = globalThis.setTimeout(unrelatedCallback);
  return unrelatedTimer;
}
let inventoryReads = 0;
let inventoryReadError = false;
function mark(name) { fs.writeFileSync(join(dir, name), ''); }
function armed() {
  if (dir === undefined) return undefined;
  const path = join(dir, 'armed');
  return fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, 'utf8')) : undefined;
}
async function until(name) {
  const path = join(dir, name);
  if (fs.existsSync(path)) return;
  await new Promise((resolve, reject) => {
    const watcher = fs.watch(dir, () => {
      if (!fs.existsSync(path)) return;
      watcher.close();
      clear(timer);
      resolve();
    });
    const remaining = deadline() - Date.now();
    if (remaining <= 0) {
      watcher.close();
      reject(new Error('Guard probe owner deadline expired'));
      return;
    }
    const timer = timeout(() => {
      watcher.close();
      reject(new Error('Guard probe did not receive ' + name));
    }, remaining);
    if (fs.existsSync(path)) {
      watcher.close();
      clear(timer);
      resolve();
    }
  });
}
globalThis.setTimeout = (callback, milliseconds, ...args) => {
  const state = armed();
  const stack = new Error().stack ?? '';
  if (state?.mode !== 'projection' || process.env.OK_TEST_CONTENT_DIR !== state.contentDir)
    return timeout(callback, milliseconds, ...args);
  if (callback === unrelatedCallback) {
    mark('unrelated-debounce-observed');
    fs.writeFileSync(join(dir, 'unrelated-debounce-stack'), stack);
  }
  if (cliStart && milliseconds === 250)
    fs.writeFileSync(join(dir, 'projection-timer-stack'), stack);
  if (milliseconds === 250 && stack.includes('nudgeProjection')) {
    mark('projection-pending');
    return timeout(async () => {
      await until('projection-release');
      callback(...args);
    }, milliseconds);
  }
  if (stack.includes('Hocuspocus.storeDocumentHooks') && stack.includes('debounce')) {
    fs.writeFileSync(join(dir, 'store-timer-stack'), stack);
    const state = { cancelled: false };
    const timer = timeout(async () => {
      await until('context-closed');
      if (!state.cancelled) callback(...args);
    }, milliseconds);
    stores.set(timer, state);
    mark('store-pending');
    return timer;
  }
  return timeout(callback, milliseconds, ...args);
};
globalThis.clearTimeout = (timer) => {
  const state = stores.get(timer);
  if (state) {
    state.cancelled = true;
    stores.delete(timer);
    mark('store-flushed');
  }
  return clear(timer);
};
fsp.writeFile = async (path, ...args) => {
  const state = armed();
  if (state?.mode === 'held-before-draft' && String(path).startsWith(state.contentDir + sep) &&
      String(path).includes('.publication-draft.tmp.') &&
      Buffer.from(args[0]).toString('utf8').includes('Guard held edit')) {
    mark('held-before-draft');
    await until('held-draft-release');
    return write(path, ...args);
  }
  if (state?.mode === 'projection' && String(path).startsWith(state.contentDir + sep) &&
      String(path).includes('.publication-draft.tmp.') &&
      Buffer.from(args[0]).toString('utf8').includes('Guard pending edit')) {
    await until('projection-release');
    const result = await write(path, ...args);
    mark('draft-written');
    await until('publication-release');
    mark('draft-write-returned');
    return result;
  }
  return write(path, ...args);
};
http.Server.prototype.emit = function(event, request, ...args) {
  if (event === 'request' && request.headers['openknowledge-guard-debounce-control'] === '1') {
    const timer = debounceUnrelated();
    fs.writeFileSync(join(dir, 'unrelated-debounce-classification'), String(stores.has(timer)));
    globalThis.clearTimeout(timer);
    fs.rmSync(join(dir, 'store-pending'), { force: true });
  }
  if (event === 'request' && request.url?.split('?')[0] === '/api/test-settle') {
    const mode = armed()?.mode;
    const response = args[0];
    if (mode === 'held-before-draft') {
      response.once('finish', () => {
        const path = join(dir, 'held-response-status');
        fs.writeFileSync(path + '.tmp', String(response.statusCode));
        fs.renameSync(path + '.tmp', path);
      });
    }
    if (mode === 'projection' && fs.existsSync(join(dir, 'context-closed')) &&
        !fs.existsSync(join(dir, 'settle-requested'))) {
      response.once('finish', () => {
        if (response.statusCode >= 200 && response.statusCode < 300 &&
            !fs.existsSync(join(dir, 'draft-write-returned')))
          mark('settle-ack-before-writer');
        mark('pending-settle-response-observed');
      });
    }
    mark('settle-requested');
    mark('projection-release');
    mark('publication-release');
  }
  return emit.call(this, event, request, ...args);
};
fs.readdirSync = (path, ...args) => {
  const state = armed();
  if (state === undefined || String(path) !== state.contentDir ||
      !fs.existsSync(join(dir, 'inventory-armed')) ||
      !new Error().stack?.includes('worker-content-guard')) return readdir(path, ...args);
  if (state.mode === 'read-error' && !inventoryReadError) {
    inventoryReadError = true;
    const moved = String(path) + '.guard-read';
    fs.renameSync(path, moved);
    try { return readdir(path, ...args); }
    finally { fs.renameSync(moved, path); mark('inventory-error'); }
  }
  const entries = readdir(path, ...args);
  if (state.mode !== 'projection') return entries;
  if (fs.existsSync(join(dir, 'settle-requested'))) {
    if (!fs.existsSync(join(dir, 'draft-write-returned'))) mark('settled-inventory-too-early');
    return entries;
  }
  if (inventoryReads++ === 0) {
    mark('clean-inventory');
    mark('projection-release');
    const remaining = deadline() - Date.now();
    if (remaining <= 0) throw new Error('Guard probe owner deadline expired');
    execFileSync(process.execPath, ['--input-type=module', '-e',
      "import fs from 'node:fs'; const dir=process.argv[1]; const path=dir+'/draft-written'; let timer; const done=()=>{if(fs.existsSync(path)){watcher.close();clearTimeout(timer)}}; const watcher=fs.watch(dir,done); timer=setTimeout(()=>{watcher.close();process.exitCode=1},Number(process.argv[2])-Date.now()); done();",
      dir, String(deadline())], { timeout: remaining, stdio: 'ignore' });
  } else {
    mark('draft-inventory');
    mark('publication-release');
  }
  return entries;
};
syncBuiltinESMExports();
`,
        );
        try {
          await use({ dir, preload });
        } finally {
          for (const name of [
            'projection-release',
            'publication-release',
            'context-closed',
            'held-draft-release',
          ]) {
            writeFileSync(join(dir, name), '');
          }
          rmSync(dir, { recursive: true, force: true });
        }
      },
      { scope: 'worker' },
    ],
    workerServerEnv: async ({ publicationProbe }, use) => {
      await use({
        NODE_OPTIONS: `--import=${publicationProbe.preload}`,
        OK_GUARD_PROBE_DIR: publicationProbe.dir,
      });
    },
  },
);

const cliPublicationTest = publicationTest.extend({
  workerServerEnv: async ({ publicationProbe }, use) => {
    await use({
      NODE_OPTIONS: `--import=${publicationProbe.preload}`,
      OK_GUARD_PROBE_DIR: publicationProbe.dir,
      [PRODUCTION_SHELL_ENV]: '1',
    });
  },
});

for (const { runner, title, compiledCli } of [
  {
    runner: publicationTest,
    title:
      'the guard joins a pending publication after context close and keeps its failure controls',
    compiledCli: false,
  },
  {
    runner: cliPublicationTest,
    title:
      'the real CLI guard joins a pending publication after context close and keeps its failure controls',
    compiledCli: true,
  },
]) {
  runner(title, async ({ workerServer, api, publicationProbe }, testInfo) => {
    const { dir: probeDir, preload } = publicationProbe;
    const config = join(probeDir, 'cases.config.ts');
    const deadline = Date.now() + testInfo.timeout;
    publishProbeRecord(probeDir, 'deadline', String(deadline));
    if (compiledCli) {
      await testInfo.attach('compiled-cli-launch', {
        body: readFileSync(join(probeDir, 'cli-launch.json')),
        contentType: 'application/json',
      });
    }
    await api.createPage('guard-pending.md');
    await api.createPage('guard-held.md');
    await expect
      .poll(() =>
        ['guard-pending.md', 'guard-held.md'].map((name) =>
          existsSync(join(workerServer.contentDir, name)),
        ),
      )
      .toEqual([true, true]);
    try {
      writeFileSync(join(probeDir, 'package.json'), JSON.stringify({ type: 'module' }));
      writeFileSync(
        config,
        `export default { ...${JSON.stringify({
          testDir: probeDir,
          testMatch: '*.guard-case.ts',
          workers: 1,
          retries: 0,
          timeout: testInfo.timeout / 4,
          globalTimeout: testInfo.timeout / 2,
          use: { headless: true, trace: 'off', video: 'off' },
        })}, reporter: [['json', { outputFile: process.env.OK_GUARD_PROBE_REPORT }]] };`,
      );
      writeFileSync(
        join(probeDir, 'settle.guard-case.ts'),
        `import { writeFileSync, readFileSync, existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test as appTest, expect, waitForActiveProviderSynced } from ${JSON.stringify(join(APP_PACKAGE_ROOT, 'tests/stress/_helpers/index.ts'))};
const dir = ${JSON.stringify(probeDir)};
function publishArmed(body) {
  const draft = join(dir, 'armed.' + process.pid + '.draft');
  writeFileSync(draft, body);
  renameSync(draft, join(dir, 'armed'));
}
const test = appTest.extend({ workerServer: [async ({}, use) => {
  try { await use(${JSON.stringify({ port: workerServer.port, baseURL: workerServer.baseURL, contentDir: workerServer.contentDir })}); }
  finally {
    publishArmed('{}');
    writeFileSync(join(dir, 'held-draft-release'), '');
  }
}, { scope: 'worker' }] });
test('a pending page publication passes after context close', async ({ page, workerServer }) => {
  await page.goto('/#/guard-pending.md');
${compiledCli ? '' : 'await waitForActiveProviderSynced(page);'}
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toBeVisible();
  expect((await page.request.post('/api/test-settle')).ok()).toBe(true);
  for (const name of ['settle-requested', 'projection-release', 'publication-release'])
    rmSync(join(dir, name), { force: true });
  publishArmed(JSON.stringify({ mode: 'projection', contentDir: workerServer.contentDir }));
  expect((await page.request.get('/v1/brains/local/bootstrap', { headers: { 'openknowledge-guard-debounce-control': '1' } })).ok()).toBe(true);
  await page.locator('.ProseMirror:not(.composer-prosemirror)').fill('Guard pending edit');
  await expect.poll(() => existsSync(join(dir, 'projection-pending'))).toBe(true);
  await expect.poll(() => existsSync(join(dir, 'store-pending'))).toBe(true);
  const storeTimerStack = readFileSync(join(dir, 'store-timer-stack'), 'utf8');
  expect(storeTimerStack).toContain('Hocuspocus.storeDocumentHooks');
  expect(storeTimerStack).toContain('debounce');
  await page.close();
  writeFileSync(join(dir, 'context-closed'), '');
  writeFileSync(join(dir, 'inventory-armed'), '');
});
test('a stuck target-named publication still fails', async ({ workerServer }) => {
  writeFileSync(join(workerServer.contentDir, 'guard-stuck.md.publication-draft.tmp.planted'), 'stuck');
});
test('a stuck short-named publication still fails', async ({ workerServer }) => {
  writeFileSync(join(workerServer.contentDir, '.ok-digest.publication-draft.tmp.planted'), 'stuck');
});
test('an unreadable teardown inventory still fails', async ({ workerServer }) => {
  publishArmed(JSON.stringify({ mode: 'read-error', contentDir: workerServer.contentDir }));
  writeFileSync(join(dir, 'inventory-armed'), '');
});
test('a publication held before its draft does not pass', async ({ page, workerServer }) => {
  await page.goto('/#/guard-held.md');
${compiledCli ? '' : 'await waitForActiveProviderSynced(page);'}
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
  await expect(editor).toBeVisible();
  rmSync(join(dir, 'held-draft-release'), { force: true });
  publishArmed(JSON.stringify({ mode: 'held-before-draft', contentDir: workerServer.contentDir }));
  await editor.fill('Guard held edit');
  await expect.poll(() => existsSync(join(dir, 'held-before-draft'))).toBe(true);
  await page.close();
  writeFileSync(join(dir, 'held-context-closed'), '');
});`,
      );
      const run = await runNestedPlaywright({
        args: ['--config', config],
        runDirPrefix: 'ok-guard-settle-run-',
        env: (runDir) =>
          createNestedPlaywrightEnv({
            CI: '',
            NODE_OPTIONS: `--import=${preload}`,
            OK_GUARD_PROBE_DIR: probeDir,
            OK_GUARD_PROBE_REPORT: join(runDir, 'results.json'),
          }),
      });
      const report = run.report;
      if (report === undefined)
        throw new Error(`Guard probe produced no report: ${run.transcript}`);
      const witnesses = Object.fromEntries(
        [
          'projection-pending',
          'store-pending',
          'context-closed',
          'draft-written',
          'inventory-error',
          'held-before-draft',
          'held-context-closed',
          'pending-settle-response-observed',
          'settle-ack-before-writer',
          'settled-inventory-too-early',
        ].map((name) => [name, existsSync(join(probeDir, name))]),
      );
      const heldResponseStatusPath = join(probeDir, 'held-response-status');
      const readHeldResponseStatus = () =>
        existsSync(heldResponseStatusPath)
          ? Number(readFileSync(heldResponseStatusPath, 'utf8'))
          : undefined;
      const unrelatedStackPath = join(probeDir, 'unrelated-debounce-stack');
      const unrelatedClassificationPath = join(probeDir, 'unrelated-debounce-classification');
      const unrelatedDebounce = {
        observed: existsSync(join(probeDir, 'unrelated-debounce-observed')),
        stack: existsSync(unrelatedStackPath)
          ? readFileSync(unrelatedStackPath, 'utf8')
          : undefined,
        classifiedAsStore: existsSync(unrelatedClassificationPath)
          ? readFileSync(unrelatedClassificationPath, 'utf8')
          : undefined,
      };
      await testInfo.attach('settlement-guard-results', {
        body: JSON.stringify({
          witnesses,
          unrelatedDebounce,
          forcingStacks: Object.fromEntries(
            ['projection-timer-stack', 'store-timer-stack'].map((name) => [
              name,
              existsSync(join(probeDir, name))
                ? readFileSync(join(probeDir, name), 'utf8')
                : undefined,
            ]),
          ),
          heldResponseStatus: readHeldResponseStatus(),
          report,
          transcript: run.transcript,
        }),
        contentType: 'application/json',
      });
      expect(witnesses, run.transcript).toEqual({
        'projection-pending': true,
        'store-pending': true,
        'context-closed': true,
        'draft-written': true,
        'inventory-error': true,
        'held-before-draft': true,
        'held-context-closed': true,
        'pending-settle-response-observed': true,
        'settle-ack-before-writer': false,
        'settled-inventory-too-early': false,
      });
      expect(report.errors, run.transcript).toEqual([]);
      const results = specsOf(report.suites).map((spec) => ({
        title: spec.title,
        results: spec.tests.flatMap((execution) =>
          execution.results.map((result) => ({
            status: result.status,
            errors: result.errors.map((error) => error.message),
          })),
        ),
      }));
      expect(results, run.transcript).toEqual([
        {
          title: 'a pending page publication passes after context close',
          results: [{ status: 'passed', errors: [] }],
        },
        {
          title: 'a stuck target-named publication still fails',
          results: [
            {
              status: 'failed',
              errors: [
                expect.stringContaining(
                  'Worker content leftovers: guard-stuck.md.publication-draft.tmp.planted',
                ),
              ],
            },
          ],
        },
        {
          title: 'a stuck short-named publication still fails',
          results: [
            {
              status: 'failed',
              errors: [
                expect.stringContaining(
                  'Worker content leftovers: .ok-digest.publication-draft.tmp.planted',
                ),
              ],
            },
          ],
        },
        {
          title: 'an unreadable teardown inventory still fails',
          results: [{ status: 'failed', errors: [expect.stringContaining('ENOENT')] }],
        },
        {
          title: 'a publication held before its draft does not pass',
          results: [{ status: 'failed', errors: [expect.any(String)] }],
        },
      ]);
      await expect.poll(readHeldResponseStatus).toBeGreaterThanOrEqual(400);
      await testInfo.attach('held-settlement-response', {
        body: JSON.stringify({ status: readHeldResponseStatus() }),
        contentType: 'application/json',
      });
      expect(run.exitCode).toBe(1);
      expect(unrelatedDebounce.observed).toBe(true);
      expect(unrelatedDebounce.stack).toContain('debounceUnrelated');
      expect(unrelatedDebounce.stack).not.toContain('Hocuspocus.storeDocumentHooks');
      expect(unrelatedDebounce.classifiedAsStore).toBe('false');
    } finally {
      writeFileSync(join(probeDir, 'projection-release'), '');
      writeFileSync(join(probeDir, 'publication-release'), '');
      writeFileSync(join(probeDir, 'context-closed'), '');
      writeFileSync(join(probeDir, 'held-draft-release'), '');
      publishProbeRecord(probeDir, 'armed', '{}');
      if (!compiledCli) await api.testReset('guard-held');
      for (const path of [
        'guard-stuck.md.publication-draft.tmp.planted',
        '.ok-digest.publication-draft.tmp.planted',
      ]) {
        rmSync(join(workerServer.contentDir, path), { force: true });
      }
    }
  });
}
