#!/usr/bin/env -S npx tsx

import { Buffer } from 'node:buffer';
import { setTimeout as wait } from 'node:timers/promises';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { ServerInfoSuccessSchema } from '@inkeep/openknowledge-core';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import * as Y from 'yjs';
import { fetchBrainListing } from '../brain-listing.test-helper';
import { writeDocumentAt } from '../write-document.test-helper.ts';
import { generateMarkdown } from './synthetic';

const BASE = process.env.STRESS_BASE_URL ?? 'http://localhost:5173';
const WS_URL = `${BASE.replace('http', 'ws')}/collab`;
const BRAIN_API = `${BASE}/v1/brains/local`;

interface Tier {
  name: string;
  lines: number | 'largest-under-open-limit';
  timeout: number;
}

const LARGEST_TIER: Tier = {
  name: 'largest-under-open-limit',
  lines: 'largest-under-open-limit',
  timeout: 60_000,
};

const TIERS: Tier[] = [
  { name: 'small-realistic', lines: 500, timeout: 15_000 },
  { name: 'medium-realistic', lines: 2000, timeout: 30_000 },
  LARGEST_TIER,
];

const OPEN_LIMIT_SHARE = 0.9;
const S3_WRITES = 5;
const S5_WRITES = 5;

let pageBudgetBytes = 0;

async function readPageBudgetBytes(): Promise<number> {
  const res = await fetch(`${BASE}/api/server-info`);
  if (!res.ok) throw new Error(`server-info failed: ${res.status}`);
  const limit = ServerInfoSuccessSchema.parse(await res.json()).documentCreation
    ?.editorOpenByteLimit;
  if (typeof limit !== 'number')
    throw new Error('server-info advertises no documentCreation.editorOpenByteLimit');
  return Math.floor(limit * OPEN_LIMIT_SHARE);
}

function pageBytes(writes: readonly string[]): number {
  return writes.reduce((total, write) => total + Buffer.byteLength(write, 'utf8') + 2, 0);
}

function linesFor(tier: Tier, writesAt: (lines: number) => readonly string[]): number {
  if (tier.lines !== 'largest-under-open-limit') return tier.lines;
  const fits = (lines: number) => pageBytes(writesAt(lines)) <= pageBudgetBytes;
  if (!fits(1)) throw new Error(`a one-line page exceeds the ${pageBudgetBytes}-byte budget`);
  let low = 1;
  let high = 2;
  while (fits(high)) {
    low = high;
    high *= 2;
  }
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid;
  }
  return low;
}

function s1Writes(lines: number): [string] {
  return [generateMarkdown(lines)];
}

function s3Writes(lines: number): string[] {
  const content = generateMarkdown(lines);
  return Array.from({ length: S3_WRITES }, (_, i) => `${content}\n\n## API Write ${i + 1}\n`);
}

function s5Writes(lines: number): string[] {
  const content = generateMarkdown(lines);
  return Array.from({ length: S5_WRITES }, (_, i) => `${content}\n\n## Rapid API Write ${i + 1}\n`);
}

function s8Writes(lines: number): [string] {
  return [generateMarkdown(lines, { unicode: true })];
}

async function resetServer(): Promise<void> {
  const res = await fetch(`${BASE}/api/test-reset`, { method: 'POST' });
  if (!res.ok) throw new Error(`test-reset failed: ${res.status}`);
}

async function agentWriteMd(
  markdown: string,
  agentId = 'stress-api',
  docName = 'test-doc',
): Promise<string> {
  const res = await writeDocumentAt(
    BRAIN_API,
    `${docName}.md`,
    { content: markdown, mode: 'append' },
    { headers: { [SESSION_ID_HEADER]: agentId, [SESSION_NAME_HEADER]: agentId } },
  );
  if (!res.ok) throw new Error(`documents.write failed: ${res.status} ${await res.text()}`);
  const { sessionId } = (await res.json()) as { sessionId?: unknown };
  if (typeof sessionId !== 'string') throw new Error('documents.write answered no sessionId');
  return sessionId;
}

async function agentUndo(sessionId: string, docName = 'test-doc'): Promise<void> {
  const lookup = await fetch(
    `${BRAIN_API}/documents/lookup?${new URLSearchParams({ path: `${docName}.md` })}`,
    { headers: { 'openknowledge-connection-type': 'browser' } },
  );
  if (!lookup.ok)
    throw new Error(`documents.lookup failed: ${lookup.status} ${await lookup.text()}`);
  const { id } = (await lookup.json()) as { id: string };
  const res = await fetch(`${BRAIN_API}/documents/${encodeURIComponent(id)}/undo`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'browser', 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  });
  if (!res.ok) throw new Error(`documents.undo failed: ${res.status} ${await res.text()}`);
}

function createProvider(): { provider: HocuspocusProvider; doc: Y.Doc; destroy: () => void } {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: WS_URL,
    name: 'test-doc',
    document: doc,
    connect: true,
    token: JSON.stringify({ clientConnectionType: 'browser' }),
  });

  return {
    provider,
    doc,
    destroy: () => {
      provider.destroy();
      doc.destroy();
    },
  };
}

async function waitForSync(provider: HocuspocusProvider, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Provider sync timeout')), timeoutMs);
    provider.on('synced', () => {
      clearTimeout(timer);
      resolve();
    });
    if (provider.isSynced) {
      clearTimeout(timer);
      resolve();
    }
  });
}

interface ScenarioResult {
  scenario: string;
  tier: string;
  elapsed: number;
  pass: boolean;
  error?: string;
}

const results: ScenarioResult[] = [];
let failures = 0;

async function runScenario(
  scenario: string,
  tier: Tier,
  fn: (doc: Y.Doc) => Promise<void>,
): Promise<void> {
  const start = performance.now();
  await resetServer();
  await wait(500);

  const { provider, doc, destroy } = createProvider();

  try {
    await waitForSync(provider);
    await fn(doc);
    const elapsed = Math.round(performance.now() - start);
    results.push({ scenario, tier: tier.name, elapsed, pass: true });
    console.log(
      `[stress-api] scenario=${scenario} tier=${tier.name} elapsed=${elapsed}ms result=pass`,
    );
  } catch (e) {
    const elapsed = Math.round(performance.now() - start);
    const error = e instanceof Error ? e.message : String(e);
    results.push({ scenario, tier: tier.name, elapsed, pass: false, error });
    console.error(
      `[stress-api] scenario=${scenario} tier=${tier.name} elapsed=${elapsed}ms result=FAIL: ${error}`,
    );
    failures++;
  } finally {
    destroy();
    await wait(200);
  }
}

async function runS1(tier: Tier, doc: Y.Doc): Promise<void> {
  const lines = linesFor(tier, s1Writes);
  const [content] = s1Writes(lines);
  await agentWriteMd(content);
  await wait(2000);

  const ytext = doc.getText('source');
  const text = ytext.toString();
  if (!text.includes('Section 1')) {
    throw new Error('Y.Text does not contain expected content after agent write');
  }
  if (text.length < lines * 10) {
    throw new Error(`Y.Text too short: ${text.length} chars (expected >= ${lines * 10})`);
  }
}

async function runS3(tier: Tier, doc: Y.Doc): Promise<void> {
  let session = '';

  for (const write of s3Writes(linesFor(tier, s3Writes))) {
    session = await agentWriteMd(write, 'agent-stress-s3');
    await wait(1000);
  }

  for (let i = 0; i < S3_WRITES; i++) {
    await agentUndo(session, 'test-doc');
    await wait(500);
  }

  const ytext = doc.getText('source');
  const text = ytext.toString();
  if (text.includes('API Write')) {
    throw new Error('Y.Text still contains agent content after full undo chain');
  }
}

async function runS5(tier: Tier, doc: Y.Doc): Promise<void> {
  for (const write of s5Writes(linesFor(tier, s5Writes))) {
    await agentWriteMd(write);
    await wait(100);
  }

  await wait(3000);

  const ytext = doc.getText('source');
  const text = ytext.toString();
  if (!text.includes('Rapid API Write 5')) {
    throw new Error('Y.Text does not contain last rapid write content');
  }
}

async function runS8(tier: Tier, doc: Y.Doc): Promise<void> {
  const [content] = s8Writes(linesFor(tier, s8Writes));
  await agentWriteMd(content);
  await wait(2000);

  const ytext = doc.getText('source');
  const text = ytext.toString();
  if (!text.includes('\u{1F680}')) {
    throw new Error('Y.Text does not contain expected Unicode content');
  }
}

async function main(): Promise<void> {
  console.log(`\n[stress-api] Starting HTTP + server-side CRDT stress tests`);
  console.log(`[stress-api] Base URL: ${BASE}`);
  console.log(`[stress-api] WebSocket URL: ${WS_URL}\n`);

  try {
    await fetchBrainListing(BASE, { limit: 1 });
  } catch {
    console.error('[stress-api] ERROR: Dev server not reachable. Run `pnpm dev` first.');
    process.exit(1);
  }

  pageBudgetBytes = await readPageBudgetBytes();
  for (const [scenario, writesAt] of [
    ['S1-propagation', s1Writes],
    ['S3-undo-chain', s3Writes],
    ['S5-rapid-writes', s5Writes],
    ['S8-unicode', s8Writes],
  ] as const) {
    const lines = linesFor(LARGEST_TIER, writesAt);
    console.log(
      `[stress-api] ${scenario} largest-under-open-limit: ${lines} lines per write, ${pageBytes(writesAt(lines))} page bytes of a ${pageBudgetBytes}-byte budget`,
    );
  }

  for (const tier of TIERS) {
    await runScenario('S1-propagation', tier, (doc) => runS1(tier, doc));
  }

  for (const tier of TIERS) {
    await runScenario('S3-undo-chain', tier, (doc) => runS3(tier, doc));
  }

  for (const tier of TIERS) {
    await runScenario('S5-rapid-writes', tier, (doc) => runS5(tier, doc));
  }

  for (const tier of TIERS) {
    await runScenario('S8-unicode', tier, (doc) => runS8(tier, doc));
  }

  console.log('\n[stress-api] === SUMMARY ===');
  console.log(
    `[stress-api] Total: ${results.length}, Pass: ${results.length - failures}, Fail: ${failures}`,
  );
  for (const r of results) {
    console.log(
      `  ${r.pass ? 'PASS' : 'FAIL'} ${r.scenario} @ ${r.tier} (${r.elapsed}ms)${r.error ? ` — ${r.error}` : ''}`,
    );
  }

  if (failures > 0) {
    console.error(`\n[stress-api] ${failures} scenario(s) FAILED`);
    process.exit(1);
  }

  console.log('\n[stress-api] All scenarios passed.');
}

main().catch((e) => {
  console.error('[stress-api] Fatal:', e);
  process.exit(1);
});
