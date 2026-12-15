import type { RegisteredProcess } from '@inkeep/openknowledge-core/server';
import type { ProcessTableRow } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { PRE_RENAME_NPM_PACKAGE } from '../npm-package.ts';
import { stopAfterGit, stopAfterRetire, stopAgainLater } from './host.ts';
import { classifyCloudProcesses, leftoversText, renderCloudProcesses } from './host-ps.ts';

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const APP = '/Applications/OpenKnowledge Cloud.app/Contents';
const CLI = `${APP}/Resources/app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/cli.mjs`;
const ME = 501;

const row = (pid: number, command: string, uid = ME): ProcessTableRow => ({
  pid,
  ppid: 1,
  uid,
  command,
});

const table: ProcessTableRow[] = [
  row(100, `node ${CLI} host --host-kind app --trigger login`),
  row(101, `node ${CLI} start --ok-cloud-host-child=100`),
  row(102, `node ${CLI} host folder-sync --ok-cloud-host-child=100`),
  row(200, `node ${CLI} host --host-kind cli --trigger cli`),
  row(201, `node ${CLI} start --ok-cloud-host-child=77`),
  row(202, `node ${CLI} host folder-sync --ok-cloud-host-child=100`),
  row(203, `node ${CLI} host folder-sync --ok-cloud-host-child=100`, 502),
  row(
    300,
    `${APP}/Library/LoginItems/OpenKnowledge Cloud Menu.app/Contents/MacOS/OpenKnowledge Cloud`,
  ),
  row(301, '/opt/OpenKnowledge Cloud/openknowledge-cloud --background'),
  row(400, `node ${CLI} mcp`),
  row(401, 'node /usr/local/bin/openknowledge-cloud mcp'),
  row(403, `bash ${APP}/Resources/cli/bin/ok.sh mcp`),
  row(402, 'node /usr/local/bin/openknowledge mcp'),
  row(500, 'node /usr/local/bin/openknowledge-cloud host ps'),
  row(600, '/usr/bin/vim notes.md'),
  row(601, `/bin/zsh -c node ${CLI} host --host-kind cli`),
  row(602, 'node /tmp/other.mjs host folder-sync --ok-cloud-host-child=100'),
];

const host = [
  { pid: 100, kind: 'gateway-host' as const, startedAt: '2026-10-13T00:00:00.000Z' },
  {
    pid: 101,
    kind: 'project-server' as const,
    project: 'notes',
    startedAt: '2026-10-13T00:01:00.000Z',
  },
  { pid: 102, kind: 'folder-sync' as const, startedAt: '2026-10-13T00:02:00.000Z' },
];

test('host ps lists the host and its reported children, the UI, Cloud pipes, other running hosts and same-user orphans', () => {
  const classified = classifyCloudProcesses({
    table,
    self: { pid: 500, uid: ME },
    host,
    hold: () => null,
  });
  const { list } = classified;
  expect(list.host).toMatchObject({ pid: 100, role: 'gateway-host' });
  expect(list.children.map((entry) => [entry.pid, entry.role, entry.brain])).toEqual([
    [101, 'project-server', 'notes'],
    [102, 'folder-sync', undefined],
  ]);
  expect(list.ui.map((entry) => [entry.pid, entry.role])).toEqual([
    [300, 'menu-bar'],
    [301, 'tray'],
  ]);
  expect(list.pipes.map((entry) => entry.pid)).toEqual([400, 401]);
  expect(list.otherHosts.map((entry) => [entry.pid, entry.role])).toEqual([[200, 'gateway-host']]);
  expect(list.orphans.map((orphan) => [orphan.pid, orphan.kind, orphan.hostPid])).toEqual([
    [201, 'project-server', 77],
    [202, 'folder-sync', 100],
  ]);
  expect(list.scan).toBe('complete');
  expect(list.killCommand).toBe('kill 201 202');
  const text = renderCloudProcesses(classified);
  expect(text).toContain(
    "Other background processes (1), not reported by this home folder's background process and not shown to be abandoned, so not offered for cleanup:",
  );
  expect(text).toContain('Orphans (2)');
  expect(text).toContain('then run: kill 201 202');
});

test('with no host for this home, other running hosts are listed apart and only children whose host is gone are orphans', () => {
  const classified = classifyCloudProcesses({
    table,
    self: { pid: 500, uid: ME },
    host: 'none',
    hold: () => null,
  });
  const { list } = classified;
  expect(list.host).toBeNull();
  expect(list.otherHosts.map((entry) => entry.pid)).toEqual([100, 200]);
  expect(list.orphans.map((orphan) => orphan.pid)).toEqual([201]);
  expect(list.killCommand).toBe('kill 201');
});

test('without a process table only the host report is listed and the orphan scan says so', () => {
  const classified = classifyCloudProcesses({
    table: null,
    self: { pid: 1, uid: undefined },
    host,
    hold: () => null,
  });
  const { list } = classified;
  expect(list.children).toHaveLength(2);
  expect(list.orphans).toEqual([]);
  expect(list.killCommand).toBeNull();
  expect(renderCloudProcesses(classified)).toContain('Orphan scan: not available');
});

test('a running host that cannot report its children still owns the processes it parents', () => {
  const legacy = [
    row(100, `node ${CLI} host --host-kind app --trigger login`),
    { ...row(110, `node ${CLI} host folder-sync`), ppid: 100 },
    row(111, `node ${CLI} host folder-sync`),
  ];
  const classified = classifyCloudProcesses({
    table: legacy,
    self: { pid: 500, uid: ME },
    host: [{ pid: 100, kind: 'gateway-host', startedAt: '2026-10-13T00:00:00.000Z' }],
    hold: () => null,
  });
  const { list } = classified;
  expect(list.children).toEqual([expect.objectContaining({ pid: 110, role: 'folder-sync' })]);
  expect(list.orphans.map((orphan) => orphan.pid)).toEqual([111]);
});

test('a bare brain-check command identifies a child only under its confirmed Cloud host', () => {
  const entry = '/opt/shared/dist/cli.mjs';
  const helper = `node ${entry} brain-check-helper`;
  const gateway = `node ${entry} host --host-kind cli --trigger cli`;
  const { list } = classifyCloudProcesses({
    table: [
      row(100, gateway),
      { ...row(110, helper), ppid: 100 },
      row(111, helper),
      row(200, gateway),
      { ...row(210, helper), ppid: 200 },
      row(220, `node ${entry} host folder-sync --ok-cloud-host-child=77`),
    ],
    self: { pid: 500, uid: ME },
    host: host.filter((entry) => entry.kind === 'gateway-host'),
    hold: () => null,
  });
  expect(list.host).toMatchObject({ pid: 100, role: 'gateway-host' });
  expect(list.otherHosts.map((other) => other.pid)).toEqual([200]);
  expect(list.orphans.map((orphan) => orphan.pid)).toEqual([220]);
  expect(list.children).toEqual([
    expect.objectContaining({
      pid: 110,
      role: expect.not.stringMatching(
        /^(gateway-host|project-server|folder-sync|menu-bar|tray|pipe)$/,
      ),
      command: helper,
    }),
  ]);
});

const PRE_RENAME_CLI = `${APP}/Resources/app.asar.unpacked/node_modules/${PRE_RENAME_NPM_PACKAGE}/dist/cli.mjs`;

test.each([
  ['this version', CLI],
  ['a version from before the npm package rename', PRE_RENAME_CLI],
])(
  'a brain check the packaged app of %s launched is its host’s child, and an orphan once that host is gone',
  (_, cli) => {
    const app = `${APP}/MacOS/OpenKnowledge Cloud`;
    const helper = (hostPid: number) =>
      `${app} ${cli} brain-check-helper --ok-cloud-host-child=${hostPid}`;
    const { list } = classifyCloudProcesses({
      table: [
        row(100, `${app} ${cli} host --host-kind app --trigger login`),
        { ...row(110, helper(100)), ppid: 100 },
        row(120, helper(90)),
      ],
      self: { pid: 500, uid: ME },
      host: [
        { pid: 100, kind: 'gateway-host', startedAt: '2026-10-13T00:00:00.000Z' },
        { pid: 110, kind: 'brain-check-helper', startedAt: '2026-10-13T00:00:01.000Z' },
      ],
      hold: () => null,
    });
    expect(list.children).toEqual([
      expect.objectContaining({ pid: 110, role: 'brain-check-helper', command: helper(100) }),
    ]);
    expect(list.orphans).toEqual([
      expect.objectContaining({
        pid: 120,
        kind: 'brain-check-helper',
        hostPid: 90,
        command: helper(90),
        cleanup: 'information-only',
      }),
    ]);
    expect(list.killCommand).toBeNull();
  },
);

const packagedBrainCheck = `${APP}/Frameworks/OpenKnowledge Cloud Server.app/Contents/MacOS/OpenKnowledge Cloud Helper ${CLI} brain-check-helper`;
const markedBrainCheck = `${packagedBrainCheck} --ok-cloud-host-child=7821`;

for (const { name, pid, command, uid } of [
  { name: 'a host PID with a trailing word', pid: 125, command: `${markedBrainCheck}oops` },
  {
    name: 'an extra argument after the host PID',
    pid: 130,
    command: `${markedBrainCheck} some-argument`,
  },
  {
    name: 'another program passed the CLI entry as an argument',
    pid: 133,
    command: `node /tmp/script.mjs ${CLI} brain-check-helper --ok-cloud-host-child=77`,
  },
  { name: 'a zero host PID', pid: 134, command: `${packagedBrainCheck} --ok-cloud-host-child=0` },
  {
    name: 'a fractional host PID',
    pid: 135,
    command: `${packagedBrainCheck} --ok-cloud-host-child=12.4`,
  },
  { name: 'another user’s brain check', pid: 136, command: markedBrainCheck, uid: 502 },
]) {
  test(`the Cloud orphan inventory excludes ${name}`, () => {
    const { list } = classifyCloudProcesses({
      table: [row(120, markedBrainCheck), row(pid, command, uid)],
      self: { pid: 500, uid: ME },
      host: 'none',
      hold: () => null,
    });
    expect(list.orphans.map((orphan) => [orphan.pid, orphan.cleanup])).toEqual([
      [120, 'information-only'],
    ]);
  });
}

test('a brain check whose recorded host is another running host is not an orphan', () => {
  const { list } = classifyCloudProcesses({
    table: [
      row(200, `node ${CLI} host --host-kind cli --trigger cli`),
      row(120, markedBrainCheck),
      row(121, `${packagedBrainCheck} --ok-cloud-host-child=200`),
    ],
    self: { pid: 500, uid: ME },
    host: 'none',
    hold: () => null,
  });
  expect(list.otherHosts.map((other) => other.pid)).toEqual([200]);
  expect(list.orphans.map((orphan) => [orphan.pid, orphan.cleanup])).toEqual([
    [120, 'information-only'],
  ]);
});

test('a brain check whose recorded host is this home’s stopping host is not an orphan after that host exits', () => {
  const { list } = classifyCloudProcesses({
    table: [
      row(120, markedBrainCheck),
      row(121, `${packagedBrainCheck} --ok-cloud-host-child=200`),
    ],
    self: { pid: 500, uid: ME },
    host: { stopping: 200 },
    hold: () => null,
  });
  expect(list.orphans.map((orphan) => [orphan.pid, orphan.cleanup])).toEqual([
    [120, 'information-only'],
  ]);
});

test('an orphaned brain check stays in the Cloud JSON orphans marked information only, and the orphans marked offered are exactly what the cleanup command stops', () => {
  const classified = classifyCloudProcesses({
    table: [
      row(202, `node ${CLI} host folder-sync --ok-cloud-host-child=100`),
      row(120, markedBrainCheck),
    ],
    self: { pid: 500, uid: ME },
    host: 'none',
    hold: () => null,
  });
  const { list } = classified;
  const stopped = (list.killCommand?.match(/\d+/g) ?? []).map(Number).sort((a, b) => a - b);
  expect.soft(stopped).toEqual([202]);
  expect.soft(list.orphans).toContainEqual(
    expect.objectContaining({
      pid: 120,
      kind: 'brain-check-helper',
      command: markedBrainCheck,
      cleanup: 'information-only',
    }),
  );
  expect
    .soft(
      list.orphans
        .filter((orphan) => orphan.cleanup === 'offered')
        .map((orphan) => orphan.pid)
        .sort((a, b) => a - b),
    )
    .toEqual([202]);
  expect.soft(list.orphans.map((orphan) => [orphan.pid, orphan.cleanup])).toEqual(
    expect.arrayContaining([
      [202, 'offered'],
      [120, 'information-only'],
    ]),
  );
  expect.soft(list.orphans).toHaveLength(2);
  expect.soft(renderCloudProcesses(classified)).toMatch(/^ {2}120\s/m);
});

test('an orphaned brain check is counted with the orphans, and the stop advice names only what its command stops', () => {
  const text = renderCloudProcesses(
    classifyCloudProcesses({
      table: [
        row(120, markedBrainCheck),
        row(202, `node ${CLI} host folder-sync --ok-cloud-host-child=100`),
      ],
      self: { pid: 500, uid: ME },
      host: 'none',
      hold: () => null,
    }),
  );
  expect(text).toContain('Orphans (2), not owned by the running background process:');
  expect(text).toContain('To stop folder-sync pid 202, check each one above, then run: kill 202');
});

for (const { owner, uid } of [
  { owner: 'another user', uid: 502 },
  { owner: 'the same user', uid: ME },
]) {
  test(`a reported brain check whose PID now belongs to an unrelated process of ${owner} is listed without that process’s command`, () => {
    const { list } = classifyCloudProcesses({
      table: [
        row(100, `${APP}/MacOS/OpenKnowledge Cloud ${CLI} host --host-kind app --trigger login`),
        row(110, '/usr/bin/vim notes.md', uid),
      ],
      self: { pid: 500, uid: ME },
      host: [
        { pid: 100, kind: 'gateway-host', startedAt: '2026-10-13T00:00:00.000Z' },
        { pid: 110, kind: 'brain-check-helper', startedAt: '2026-10-13T00:00:01.000Z' },
      ],
      hold: () => null,
    });
    expect(list.children).toEqual([
      { pid: 110, role: 'brain-check-helper', startedAt: '2026-10-13T00:00:01.000Z' },
    ]);
  });
}

test('a source checkout brain check keeps its command in the live and orphan inventories', () => {
  const helper = (hostPid: number) =>
    `node /checkout/packages/cli/src/bin.ts brain-check-helper --ok-cloud-host-child=${hostPid}`;
  const { list } = classifyCloudProcesses({
    table: [{ ...row(110, helper(100)), ppid: 100 }, row(120, helper(90))],
    self: { pid: 500, uid: ME },
    host: [
      { pid: 100, kind: 'gateway-host', startedAt: '2026-10-13T00:00:00.000Z' },
      { pid: 110, kind: 'brain-check-helper', startedAt: '2026-10-13T00:00:01.000Z' },
    ],
    hold: () => null,
  });
  expect
    .soft(list.children)
    .toEqual([
      expect.objectContaining({ pid: 110, role: 'brain-check-helper', command: helper(100) }),
    ]);
  expect.soft(list.orphans).toEqual([
    expect.objectContaining({
      pid: 120,
      kind: 'brain-check-helper',
      hostPid: 90,
      command: helper(90),
      cleanup: 'information-only',
    }),
  ]);
});

test('another running host and its children are listed apart from orphans and never offered for cleanup', () => {
  const classified = classifyCloudProcesses({
    table: [
      row(200, `node ${CLI} host --host-kind cli --trigger cli`),
      row(210, `node ${CLI} start --ok-cloud-host-child=200`),
      { ...row(211, `node ${CLI} host folder-sync`), ppid: 200 },
    ],
    self: { pid: 500, uid: ME },
    host: 'none',
    hold: () => null,
  });
  const { list } = classified;
  expect(list.otherHosts).toEqual([
    {
      pid: 200,
      role: 'gateway-host',
      command: `node ${CLI} host --host-kind cli --trigger cli`,
    },
  ]);
  expect(list.orphans).toEqual([]);
  expect(list.killCommand).toBeNull();
  const text = renderCloudProcesses(classified);
  expect(text).toContain('Orphans: none');
  expect(text).not.toContain('then run:');
});

test('a host that is running but unverified is never an orphan, and neither are its children nor another running host', () => {
  const classified = classifyCloudProcesses({
    table: [
      row(200, `node ${CLI} host --host-kind cli --trigger cli`),
      row(210, `node ${CLI} start --ok-cloud-host-child=200`),
      { ...row(211, `node ${CLI} host folder-sync`), ppid: 200 },
      row(300, `node ${CLI} host --host-kind app --trigger login`),
    ],
    self: { pid: 500, uid: ME },
    host: { unverified: 200 },
    hold: () => null,
  });
  const { list } = classified;
  expect(list.otherHosts.map((entry) => entry.pid)).toEqual([300]);
  expect(list.orphans).toEqual([]);
  expect(list.killCommand).toBeNull();
});

test('while this home’s host is stopping, another home’s live host is listed apart and not offered for cleanup', () => {
  const classified = classifyCloudProcesses({
    table: [
      row(200, `node ${CLI} host --host-kind cli --trigger cli`),
      row(210, `node ${CLI} start --ok-cloud-host-child=200`),
      { ...row(211, `node ${CLI} host folder-sync`), ppid: 200 },
      row(300, `node ${CLI} host --host-kind app --trigger login`),
    ],
    self: { pid: 500, uid: ME },
    host: { stopping: 200 },
    hold: () => null,
  });
  const { list } = classified;
  expect(list.host).toBeNull();
  expect(list.otherHosts.map((entry) => entry.pid)).toEqual([300]);
  expect(list.orphans).toEqual([]);
  expect(list.killCommand).toBeNull();
  expect(classified.leftovers).toEqual({
    leftovers: [],
    leftoversScan: { undetermined: 'the background process is stopping' },
  });
  const text = renderCloudProcesses(classified);
  expect(text).toContain('Background process: pid 200, stopping');
  expect(text).toContain(
    "Other background processes (1), not reported by this home folder's background process and not shown to be abandoned, so not offered for cleanup:",
  );
  expect(text).not.toMatch(/\bkill\b/);
});

test('on Windows the orphan stop command uses taskkill', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const classified = classifyCloudProcesses({
      table: [
        row(200, `node ${CLI} start --ok-cloud-host-child=77`),
        row(201, `node ${CLI} host folder-sync --ok-cloud-host-child=77`),
      ],
      self: { pid: 500, uid: ME },
      host: 'none',
      hold: () => null,
    });
    const { list } = classified;
    expect(list.killCommand).toBe('taskkill /F /PID 200 /PID 201');
  } finally {
    if (platform) Object.defineProperty(process, 'platform', platform);
  }
});

const registered = (pid: number, fields: Partial<RegisteredProcess> = {}): RegisteredProcess => ({
  pid,
  kind: 'project-server',
  project: 'notes',
  hostPid: 77,
  osStartedAt: 1,
  startedAt: '2026-10-12T00:00:00.000Z',
  ...fields,
});

test('a registered process no host owns is listed once, as a leftover with its command line and brain apart', () => {
  const classified = classifyCloudProcesses({
    table,
    self: { pid: 500, uid: ME },
    host,
    registered: [registered(201), registered(101), registered(700, { kind: 'folder-sync' })],
    hold: () => null,
  });
  const { list } = classified;
  expect(classified.leftovers.leftovers).toEqual([
    {
      pid: 201,
      kind: 'project-server',
      brain: 'notes',
      command: `node ${CLI} start --ok-cloud-host-child=77`,
      hostPid: 77,
    },
    { pid: 700, kind: 'folder-sync', brain: 'notes', hostPid: 77 },
  ]);
  expect(list.orphans.map((orphan) => orphan.pid)).toEqual([202]);
  expect(list.killCommand).toBe('kill 202 700');
  const text = renderCloudProcesses(classified);
  expect(text).toContain('Leftovers (2)');
  expect(text).toContain('Orphans (1)');
  expect(text).not.toContain('Quitting');
  expect(text).toContain(
    '`openknowledge-cloud stop all` ends project-server pid 201 for brain notes.',
  );
  expect(text.split('\n').filter((line) => /^\s+201\s/.test(line))).toHaveLength(1);
  expect(text.endsWith('\nAn agent should ask the user to do this instead of running it.')).toBe(
    true,
  );
  expect(text.split('An agent should ask the user to do this instead of running it.')).toHaveLength(
    2,
  );
});

test('a registry scan that could not read an entry is undetermined and still lists the leftovers it read', () => {
  const unreadable = '/home/.openknowledge-cloud/run/process-3.json';
  const classified = classifyCloudProcesses({
    table: [row(201, `node ${CLI} start --ok-cloud-host-child=77`)],
    self: { pid: 500, uid: ME },
    host: 'none',
    registered: [registered(201)],
    readIssues: [`${unreadable} could not be read.`],
    hold: () => null,
  });
  expect(classified.leftovers.leftovers.map((entry) => entry.pid)).toEqual([201]);
  expect(classified.leftovers.leftoversScan).toEqual({
    undetermined: expect.stringContaining(unreadable),
  });
  const text = renderCloudProcesses(classified);
  expect(text).toContain(
    `Could not determine whether background processes from an earlier run are still running: ${unreadable}`,
  );
  expect(text).toContain('Leftovers (1)');
  expect(text.split('\n').filter((line) => /^\s+201\s/.test(line))).toHaveLength(1);
});

test('when every stray process is a registered leftover there are no orphans and no manual stop command', () => {
  const classified = classifyCloudProcesses({
    table: [row(201, `node ${CLI} start --ok-cloud-host-child=77`)],
    self: { pid: 500, uid: ME },
    host: 'none',
    registered: [registered(201)],
    hold: () => null,
  });
  const { list } = classified;
  expect(classified.leftovers.leftovers.map((entry) => entry.pid)).toEqual([201]);
  expect(list.orphans).toEqual([]);
  expect(list.killCommand).toBeNull();
  const text = renderCloudProcesses(classified);
  expect(text).not.toContain('then run:');
  expect(text.endsWith('\nAn agent should ask the user to do this instead of running it.')).toBe(
    true,
  );
});

test('a leftover whose start time is unverified gets the manual stop command beside the orphans', () => {
  const classified = classifyCloudProcesses({
    table: [
      row(200, `node ${CLI} host folder-sync --ok-cloud-host-child=88`),
      row(201, `node ${CLI} start --ok-cloud-host-child=77`),
    ],
    self: { pid: 500, uid: ME },
    host: 'none',
    registered: [registered(202)],
    unverified: [registered(201)],
    hold: () => null,
  });
  const { list } = classified;
  expect(classified.leftovers.leftovers).toEqual([
    expect.objectContaining({ pid: 202 }),
    expect.objectContaining({ pid: 201, startTimeUnknown: true }),
  ]);
  expect(list.orphans.map((orphan) => orphan.pid)).toEqual([200]);
  expect(list.killCommand).toBe('kill 200 201');
});

test('a leftover still shutting down after its retire is told to wait for that, not for a git operation', () => {
  const text = leftoversText([
    {
      pid: 4101,
      kind: 'project-server',
      brain: 'notes',
      hostPid: 99,
      reason: 'it accepted the retire request but was still running, so it was not signalled',
      endManually: false,
      wait: 'retire',
    },
  ]);
  expect(text).toContain(stopAfterRetire());
  expect(text).not.toContain(stopAfterGit());
  expect(text).not.toContain('then run:');
});

test('a held leftover from an older host with no recorded wait kind gets neutral guidance', () => {
  const text = leftoversText([
    {
      pid: 4102,
      kind: 'project-server',
      brain: 'notes',
      hostPid: 99,
      reason: 'it was held by an older host',
      endManually: false,
    },
  ]);
  expect(text).toContain(stopAgainLater());
  expect(text).not.toContain(stopAfterGit());
  expect(text).not.toContain(stopAfterRetire());
});

function classifyRunningIn(
  execPath: string,
  input: Parameters<typeof classifyCloudProcesses>[0],
): ReturnType<typeof classifyCloudProcesses> {
  const realExecPath = process.execPath;
  process.execPath = execPath;
  try {
    return classifyCloudProcesses(input);
  } finally {
    process.execPath = realExecPath;
  }
}

const everyAppsTrayAndPipes: ProcessTableRow[] = [
  row(700, '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge --background'),
  row(701, '/opt/OpenKnowledge/openknowledge --background'),
  row(702, 'node /usr/local/bin/openknowledge mcp'),
  row(710, '/Applications/OpenKnowledge Beta.app/Contents/MacOS/OpenKnowledge Beta --background'),
  row(711, '/opt/OpenKnowledge Beta/openknowledge-beta --background'),
  row(712, 'node /usr/local/bin/openknowledge-beta mcp'),
  row(720, '/opt/OpenKnowledge Cloud/openknowledge-cloud --background'),
  row(721, 'node /usr/local/bin/openknowledge-cloud mcp'),
  row(722, `node ${CLI} mcp`),
  row(730, 'node /usr/local/bin/openknowledge-dev mcp'),
];

test.each([
  ['/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge', [700, 701], [702]],
  ['/Applications/OpenKnowledge Beta.app/Contents/MacOS/OpenKnowledge Beta', [710, 711], [712]],
  ['/usr/local/bin/node', [720], [721, 722]],
])(
  'host ps run by %s lists its own app’s tray and MCP pipes, and none of a sibling app’s',
  (execPath, trays, pipes) => {
    const { list } = classifyRunningIn(execPath, {
      table: everyAppsTrayAndPipes,
      self: { pid: 500, uid: ME },
      host: 'none',
      hold: () => null,
    });
    expect(list.ui.map((entry) => [entry.pid, entry.role])).toEqual(
      trays.map((pid) => [pid, 'tray']),
    );
    expect(list.pipes.map((entry) => entry.pid)).toEqual(pipes);
  },
);
