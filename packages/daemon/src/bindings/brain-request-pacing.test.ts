import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { FolderRequestPacer } from './brain-request-pacing.ts';
import {
  type FakeHost,
  makeHarness,
  PRINCIPAL_A,
  URL_A,
  URL_SYNCED,
} from './folder-bindings-harness.test-helper.ts';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function folders() {
  const h = makeHarness({
    custodyState: async () => 'present',
    currentPrincipal: (url) => (url.endsWith('/other') ? 'another' : PRINCIPAL_A),
  });
  async function bind(projectUrl: string) {
    const folder = `/Users/me/Documents/Notes-${h.hosts.length}`;
    h.bindings.push({ folder, projectUrl, principalId: h.deps.currentPrincipal(projectUrl) });
    await h.manager.resumeForBrain(projectUrl);
    const host = h.hosts.at(-1);
    if (host?.lastInit?.serverUrl !== projectUrl) throw new Error('Host did not start');
    return host;
  }
  return { bind, manager: h.manager };
}

function grants(host: FakeHost): number[] {
  return host.received.flatMap((message) =>
    message.type === 'brain-request-granted' ? [message.id] : [],
  );
}

test('seven folders share one FIFO, with no burst after a longer retry window', async () => {
  const { bind, manager } = folders();
  const hosts: FakeHost[] = [];
  for (let i = 0; i < 7; i++) {
    const host = await bind(`${URL_A.slice(0, -1)}${i}`);
    hosts.push(host);
    host.send({ type: 'brain-request', action: 'wait', id: 1 });
  }
  const started = () => hosts.map((host) => grants(host).length);
  expect(started()).toEqual([1, 0, 0, 0, 0, 0, 0]);
  hosts[0].send({ type: 'brain-request', action: 'defer', untilMs: Date.now() + 10_000 });
  await vi.advanceTimersByTimeAsync(5_000);
  hosts[1].send({ type: 'brain-request', action: 'defer', untilMs: Date.now() + 60_000 });
  hosts[0].send({ type: 'brain-request', action: 'defer', untilMs: Date.now() + 10_000 });
  await vi.advanceTimersByTimeAsync(59_999);
  expect(started()).toEqual([1, 0, 0, 0, 0, 0, 0]);
  await vi.advanceTimersByTimeAsync(1);
  expect(started()).toEqual([1, 1, 0, 0, 0, 0, 0]);
  await vi.advanceTimersByTimeAsync(124);
  expect(started()).toEqual([1, 1, 0, 0, 0, 0, 0]);
  await vi.advanceTimersByTimeAsync(1);
  expect(started()).toEqual([1, 1, 1, 0, 0, 0, 0]);
  await vi.advanceTimersByTimeAsync(500);
  expect(started()).toEqual([1, 1, 1, 1, 1, 1, 1]);
  manager.dispose();
});

test('a hold survives a host exit, but other accounts and origins keep working', async () => {
  const { bind, manager } = folders();
  const original = await bind(URL_A);
  original.send({ type: 'brain-request', action: 'defer', untilMs: Date.now() + 10_000 });
  original.send({ type: 'brain-request', action: 'wait', id: 1 });
  original.exit();
  const sibling = await bind(URL_SYNCED);
  const other = await bind('https://cloud.example/brains/other');
  const elsewhere = await bind(URL_A.replace('cloud.example', 'elsewhere.example'));
  for (const host of [sibling, other, elsewhere])
    host.send({ type: 'brain-request', action: 'wait', id: 1 });
  expect(grants(other)).toEqual([1]);
  expect(grants(elsewhere)).toEqual([1]);
  expect(grants(sibling)).toEqual([]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(grants(original)).toEqual([]);
  expect(grants(sibling)).toEqual([1]);
  manager.dispose();
});

test('a cancelled request gives up its turn and parent loss releases queued and later calls', async () => {
  const { bind, manager } = folders();
  const host = await bind(URL_A);
  const pacer = new FolderRequestPacer((message) => host.send(message));
  pacer.deferUntil(Date.now() + 1000);
  const abort = new AbortController();
  const cancelled = pacer.wait(abort.signal);
  const next = pacer.wait(new AbortController().signal);
  abort.abort();
  await expect(cancelled).rejects.toBe(abort.signal.reason);
  await vi.advanceTimersByTimeAsync(1000);
  expect(grants(host)).toHaveLength(1);
  pacer.grant(grants(host)[0]);
  await next;
  const waiting = pacer.wait(new AbortController().signal);
  pacer.stop();
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  await expect(pacer.wait(new AbortController().signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(grants(host)).toHaveLength(1);
  manager.dispose();
});
