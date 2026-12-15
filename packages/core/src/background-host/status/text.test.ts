import { expect, test } from 'vitest';
import type { CloudFolderPhase } from '../../desktop-bridge.ts';
import { type MenuFolderSync, type MenuModel, menuFolderSync } from './model.ts';
import {
  agentRecency,
  localStartProblem,
  reachSummary,
  relativeTime,
  servingText,
  syncText,
} from './text.ts';

const now = 10 * 24 * 60 * 60_000;

test('sync wording says where a Cloud project stands, including when it has no folder here', () => {
  expect(syncText(null, now)).toBe('Cloud only');
  expect(
    syncText(
      { phase: 'up-to-date', pending: 0, lastSyncedAt: now - 2 * 60_000, pauseReason: null },
      now,
    ),
  ).toBe('In sync · last synced 2 min ago');
  expect(
    syncText({ phase: 'up-to-date', pending: 0, lastSyncedAt: null, pauseReason: null }, now),
  ).toBe('In sync');
  expect(
    syncText({ phase: 'syncing', pending: 3, lastSyncedAt: null, pauseReason: null }, now),
  ).toBe('Syncing 3 files');
  expect(
    syncText({ phase: 'offline', pending: 3, lastSyncedAt: null, pauseReason: null }, now),
  ).toBe('3 edits waiting to upload');
  expect(
    syncText({ phase: 'needs-attention', pending: 0, lastSyncedAt: null, pauseReason: null }, now),
  ).toBe('Needs attention');
});

test('a folder that keeps trying to start on its own says so, and one that needs the person does not', () => {
  expect(
    syncText(
      menuFolderSync({
        phase: 'paused',
        pending: 0,
        lastSyncedAt: null,
        pauseReason: 'locked',
        safety: null,
        stuck: [],
        startRetry: 'waiting',
      }),
      now,
    ),
  ).toBe('Another OpenKnowledge process is using this folder · Trying again on its own');
  expect(
    menuFolderSync({
      phase: 'paused',
      pending: 0,
      lastSyncedAt: null,
      pauseReason: 'locked',
      safety: null,
      stuck: [],
      startRetry: 'starting',
    }).retrying,
  ).toBe(true);
  expect(
    syncText(
      { phase: 'error', pending: 0, lastSyncedAt: null, pauseReason: null, retrying: true },
      now,
    ),
  ).toBe('Trying again on its own');
  expect(
    syncText(
      menuFolderSync({
        phase: 'paused',
        pending: 0,
        lastSyncedAt: null,
        pauseReason: 'folder-missing',
        safety: null,
        stuck: [],
        startRetry: 'stopped',
      }),
      now,
    ),
  ).toBe('Folder not found; locate it to continue');
  expect(syncText({ phase: 'error', pending: 0, lastSyncedAt: null, pauseReason: null }, now)).toBe(
    'Needs attention',
  );
});

test('a folder still uploading keeps its progress and names the files it holds alongside', () => {
  const held = {
    relPath: 'over-cap.bin',
    reason: 'too-large',
    limitBytes: 20 * 1024 ** 2,
  } as const;
  expect(
    syncText(
      { phase: 'syncing', pending: 180, lastSyncedAt: null, pauseReason: null, stuck: [held] },
      now,
    ),
  ).toBe('Syncing 180 files · 1 file not synced');
  expect(
    syncText(
      {
        phase: 'syncing',
        pending: 2,
        lastSyncedAt: null,
        pauseReason: null,
        stuck: [held, { ...held, relPath: 'link.txt', reason: 'symlink', limitBytes: null }],
      },
      now,
    ),
  ).toBe('Syncing 2 files · 2 files not synced');
});

test('serving wording and relative times', () => {
  expect(servingText('running')).toBe('In use');
  expect(servingText('idle')).toBe('Ready');
  expect(relativeTime(now - 30_000, now)).toBe('just now');
  expect(relativeTime(now - 3 * 60 * 60_000, now)).toBe('3 h ago');
});

test('the summary counts what agents can reach, and only local brains when offline', () => {
  const model: MenuModel = {
    product: 'OpenKnowledge Cloud',
    agents: [
      {
        name: 'Claude',
        clientName: null,
        lastSeen: now,
        cwd: null,
        pid: null,
        inApp: false,
        threadId: null,
        projectSelector: null,
        projectId: null,
        project: null,
        projectName: null,
      },
    ],
    local: [{ id: 'l', name: 'test', path: '/p', serving: 'idle', lastTouched: null }],
    cloud: {
      reach: 'online',
      projects: [{ id: 'c', name: 'woop', url: null, folder: null, sync: null, lastTouched: null }],
    },
    folders: [],
  };
  expect(reachSummary(model)).toBe('Agents can use 2 brains · 1 active agent');
  expect(reachSummary({ ...model, agents: [], cloud: { ...model.cloud, reach: 'offline' } })).toBe(
    'Offline · brains on this Mac still work · no active agents',
  );
});

test('the summary leads with the MCP server state when the host reports it', () => {
  const model: MenuModel = {
    product: 'OpenKnowledge Cloud',
    mcp: { state: 'ready', localUrl: 'http://127.0.0.1:24819/mcp', port: 24819 },
    agents: [],
    local: [{ id: 'l', name: 'test', path: '/p', serving: 'idle', lastTouched: null }],
    cloud: { reach: 'online', projects: [] },
    folders: [],
  };
  expect(reachSummary(model)).toBe('MCP server ready · agents can use 1 brain · no active agents');
  expect(
    reachSummary({
      ...model,
      mcp: { state: 'port-in-use', localUrl: null, port: 24819 },
      cloud: { reach: 'offline', projects: [] },
    }),
  ).toBe('MCP port in use · offline · brains on this Mac still work · no active agents');
});

test('a menu view carries the MCP state, local URL, agent count and Cloud MCP URL only when given', async () => {
  const { menuView } = await import('./view.ts');
  const { buildMenuModel } = await import('./model.ts');
  const options = { home: '/h', now, platform: 'darwin', scheme: 'okc' };
  const base = {
    product: 'OpenKnowledge Cloud',
    activity: { agents: () => [], lastTouched: () => null },
    local: [],
    cloud: { reach: 'online' as const, origin: null, projects: [] },
    folders: new Map(),
  };
  const view = menuView(
    buildMenuModel({
      ...base,
      mcp: { state: 'ready', localUrl: 'http://127.0.0.1:24819/mcp', port: 24819, connections: 0 },
      cloudMcpUrl: 'https://app.example/mcp',
    }),
    options,
  );
  expect(view.mcp).toEqual({
    state: 'ready',
    localUrl: 'http://127.0.0.1:24819/mcp',
    port: 24819,
    agents: 0,
  });
  expect(view.cloudMcpUrl).toBe('https://app.example/mcp');
  expect(view.summary.startsWith('MCP server ready · ')).toBe(true);
  const bare = menuView(buildMenuModel(base), options);
  expect('mcp' in bare).toBe(false);
  expect('cloudMcpUrl' in bare).toBe(false);
});

test('the MCP server count is its live connections, not the app chats', async () => {
  const { menuView } = await import('./view.ts');
  const { buildMenuModel } = await import('./model.ts');
  const options = { home: '/h', now, platform: 'darwin', scheme: 'okc' };
  const chat = {
    id: 'chat:t-1',
    name: 'Plan the launch',
    clientName: 'claude-code',
    lastSeen: now,
    chatState: 'ready' as const,
    cwd: null,
    pid: null,
    inApp: true,
    threadId: 't-1',
    projectSelector: null,
    projectId: null,
  };
  const facts = (chats: readonly (typeof chat)[], connections: number) =>
    buildMenuModel({
      product: 'OpenKnowledge Cloud',
      mcp: { state: 'ready', localUrl: 'http://127.0.0.1:24819/mcp', port: 24819, connections },
      activity: { agents: () => [...chats], lastTouched: () => null },
      local: [],
      cloud: { reach: 'online', origin: null, projects: [] },
      folders: new Map(),
    });
  const outsideClientOnly = menuView(facts([], 1), options);
  expect(outsideClientOnly.mcp?.agents).toBe(1);
  expect(outsideClientOnly.agents).toEqual([]);
  const chatOnly = menuView(facts([chat], 0), options);
  expect(chatOnly.mcp?.agents).toBe(0);
  expect(chatOnly.agents.map((agent) => agent.name)).toEqual(['Plan the launch']);
});

test('a menu view names where each project lives and what agents can do with it', async () => {
  const { menuView } = await import('./view.ts');
  const model: MenuModel = {
    product: 'OpenKnowledge Cloud',
    agents: [
      {
        name: 'Claude',
        clientName: null,
        lastSeen: now - 10_000,
        cwd: '/Users/me/code/site',
        pid: 9,
        inApp: false,
        threadId: null,
        projectSelector: null,
        projectId: null,
        project: null,
        projectName: null,
      },
    ],
    local: [
      {
        id: 'l',
        name: 'test',
        path: '/Users/me/projects/test',
        serving: 'running',
        lastTouched: now,
      },
    ],
    cloud: {
      reach: 'online',
      projects: [
        {
          id: 'c1',
          name: 'mcp-design',
          url: 'https://app.example/projects/p1',
          folder: '/Users/me/Wine',
          sync: { phase: 'syncing', pending: 3, lastSyncedAt: null, pauseReason: null },
          lastTouched: now,
        },
        { id: 'c2', name: 'woop', url: null, folder: null, sync: null, lastTouched: null },
      ],
    },
    folders: [
      {
        id: 'c1',
        name: 'mcp-design',
        folder: '/Users/me/Wine',
        url: 'https://app.example/projects/p1',
        sync: { phase: 'syncing', pending: 3, lastSyncedAt: null, pauseReason: null },
        lastTouched: now,
      },
    ],
  };
  const view = menuView(model, {
    home: '/Users/me',
    now,
    platform: 'darwin',
    scheme: 'openknowledge-cloud',
  });
  expect([view.local[0]?.link, ...view.cloud.map((row) => row.link)]).toEqual([
    'openknowledge-cloud://open?brain=%2FUsers%2Fme%2Fprojects%2Ftest',
    'openknowledge-cloud://open?brain=https%3A%2F%2Fapp.example%2Fprojects%2Fp1',
    null,
  ]);
  expect(view.local[0]).toMatchObject({
    detail: '~/projects/test',
    status: 'In use',
    tone: 'active',
  });
  expect(view.cloud.map((row) => [row.detail, row.status, row.tone])).toEqual([
    ['Folder ~/Wine', 'Syncing 3 files', 'syncing'],
    ['Not on this Mac', 'Cloud only', 'muted'],
  ]);
  expect(view.agents).toEqual([
    {
      name: 'Claude',
      clientName: null,
      seen: 'active now',
      folder: '~/code/site',
      pid: 9,
      inApp: false,
      link: null,
      lastSeen: now - 10_000,
      projectName: null,
    },
  ]);
  const offline = menuView(
    { ...model, cloud: { ...model.cloud, reach: 'offline' } },
    { home: '/Users/me', now, platform: 'linux', scheme: 'openknowledge-cloud' },
  );
  expect(offline.cloud.map((row) => [row.detail, row.status])).toEqual([
    ['Files on this computer in ~/Wine', '3 edits waiting to upload'],
    ['Not on this computer', 'Unavailable until online'],
  ]);
});

test('an agent in an app chat links to that chat in its project, local or Cloud', async () => {
  const { buildMenuModel } = await import('./model.ts');
  const { menuView } = await import('./view.ts');
  const agent = (brainSelector: string | null, brainId: string | null) => ({
    name: 'Claude',
    clientName: null,
    lastSeen: now,
    cwd: null,
    pid: null,
    inApp: true,
    threadId: 't1',
    projectSelector: brainSelector,
    projectId: brainId,
  });
  const model = buildMenuModel({
    product: 'OpenKnowledge Cloud',
    activity: {
      agents: () => [agent('projects/test', null), agent(null, 'b1'), agent(null, 'gone')],
      lastTouched: () => null,
    },
    local: [{ id: 'l', name: 'test', path: '/p/test', serving: 'idle', selector: 'projects/test' }],
    cloud: {
      reach: 'online',
      origin: 'https://app.example',
      projects: [{ id: 'c', name: 'wine', backendId: 'b1', selector: 'inkeep/wine' }],
    },
    folders: new Map(),
  });
  const view = menuView(model, { home: '/h', now, platform: 'darwin', scheme: 'okc' });
  expect(view.agents.map((row) => row.folder)).toEqual(['test', 'wine', '']);
  expect(view.agents.map((row) => row.link)).toEqual([
    'okc://open?brain=%2Fp%2Ftest&thread=t1',
    'okc://open?brain=https%3A%2F%2Fapp.example%2Fbrains%2Fb1&thread=t1',
    null,
  ]);
});

test('a paused folder says why, and a reason the user has to fix reads as a warning', async () => {
  const { menuView } = await import('./view.ts');
  expect(
    syncText({ phase: 'paused', pending: 0, lastSyncedAt: null, pauseReason: 'signed-out' }, now),
  ).toBe('Sign in to continue');
  expect(
    syncText({ phase: 'paused', pending: 0, lastSyncedAt: null, pauseReason: 'disk-full' }, now),
  ).toBe('Free up disk space to continue');
  expect(
    syncText({ phase: 'repairing', pending: 0, lastSyncedAt: null, pauseReason: null }, now),
  ).toBe('Repairing');
  const view = menuView(
    {
      product: 'OpenKnowledge Cloud',
      agents: [],
      local: [],
      cloud: {
        reach: 'online',
        projects: [
          {
            id: 'c1',
            name: 'wine',
            url: 'https://app.example/projects/p1',
            folder: '/Users/me/Wine',
            sync: { phase: 'paused', pending: 0, lastSyncedAt: null, pauseReason: 'auth' },
            lastTouched: now,
          },
        ],
      },
      folders: [
        {
          id: 'c1',
          name: 'wine',
          folder: '/Users/me/Wine',
          url: 'https://app.example/projects/p1',
          sync: { phase: 'paused', pending: 0, lastSyncedAt: null, pauseReason: 'auth' },
          lastTouched: now,
        },
      ],
    },
    { home: '/Users/me', now, platform: 'darwin', scheme: 'openknowledge-cloud' },
  );
  expect(view.cloud[0]).toMatchObject({
    detail: 'Folder ~/Wine',
    status: 'Sign in to continue',
    tone: 'warning',
  });
});

test('only an up-to-date folder says it is synced; every other phase names the folder plainly', async () => {
  const { menuView } = await import('./view.ts');
  const detailFor = (sync: MenuModel['cloud']['projects'][number]['sync']) =>
    menuView(
      {
        product: 'OpenKnowledge Cloud',
        agents: [],
        local: [],
        cloud: {
          reach: 'online',
          projects: [
            {
              id: 'c1',
              name: 'wine',
              url: 'https://app.example/projects/p1',
              folder: '/Users/me/Wine',
              sync,
              lastTouched: now,
            },
          ],
        },
        folders: [
          {
            id: 'c1',
            name: 'wine',
            folder: '/Users/me/Wine',
            url: 'https://app.example/projects/p1',
            sync,
            lastTouched: now,
          },
        ],
      },
      { home: '/Users/me', now, platform: 'darwin', scheme: 'openknowledge-cloud' },
    ).cloud[0]?.detail;
  const state = (phase: CloudFolderPhase, pending = 0) => ({
    phase,
    pending,
    lastSyncedAt: null,
    pauseReason: null,
  });
  expect(detailFor(state('up-to-date'))).toBe('Synced to ~/Wine');
  for (const phase of [
    'needs-attention',
    'error',
    'starting',
    'repairing',
    'syncing',
    'downloading',
  ] as const)
    expect({ phase, detail: detailFor(state(phase, 3)) }).toEqual({
      phase,
      detail: 'Folder ~/Wine',
    });
  expect(detailFor(null)).toBe('Folder ~/Wine');
});

test('offline keeps a folder conflict or a paused reason visible', async () => {
  const { menuView } = await import('./view.ts');
  const brain = (id: string, sync: MenuModel['cloud']['projects'][number]['sync']) => ({
    id,
    name: id,
    url: `https://app.example/projects/${id}`,
    folder: `/Users/me/${id}`,
    sync,
    lastTouched: now,
  });
  const brains = [
    brain('a', {
      phase: 'needs-attention',
      pending: 0,
      lastSyncedAt: null,
      pauseReason: null,
    }),
    brain('b', { phase: 'paused', pending: 0, lastSyncedAt: null, pauseReason: 'disk-full' }),
    brain('c', { phase: 'up-to-date', pending: 0, lastSyncedAt: null, pauseReason: null }),
  ];
  const model = (reach: MenuModel['cloud']['reach']): MenuModel => ({
    product: 'OpenKnowledge Cloud',
    agents: [],
    local: [],
    cloud: { reach, projects: brains },
    folders: brains.map(({ id, name, url, folder, sync, lastTouched }) => ({
      id,
      name,
      url,
      folder,
      sync,
      lastTouched,
    })),
  });
  const options = { home: '/Users/me', now, platform: 'darwin', scheme: 'okc' };
  expect(menuView(model('offline'), options).cloud.map((row) => [row.status, row.tone])).toEqual([
    ['Needs attention', 'warning'],
    ['Free up disk space to continue', 'warning'],
    ['Offline', 'muted'],
  ]);
});

test('an unsettled Cloud reads as checking, a failed listing or signed-out Cloud names its next step, and none counts as 0 brains', async () => {
  const { menuView } = await import('./view.ts');
  const options = { home: '/h', now, platform: 'darwin', scheme: 'okc' };
  const model = (reach: MenuModel['cloud']['reach']): MenuModel => ({
    product: 'OpenKnowledge Cloud',
    agents: [],
    local: [{ id: 'l', name: 'test', path: '/p', serving: 'idle', lastTouched: null }],
    cloud: { reach, projects: [] },
    folders: [],
  });
  const checking = menuView(model('unknown'), options);
  expect(checking.summary).toBe(
    'Agents can use 1 brain on this Mac · checking Cloud · no active agents',
  );
  const failed = menuView(model('unavailable'), options);
  expect(failed.summary).toBe(
    'Agents can use 1 brain on this Mac · Cloud brains could not be listed · retrying · no active agents',
  );
  expect(failed.reach).toBe('unknown');
  const signedOut = menuView(model('signed-out'), options);
  expect(signedOut.summary).toBe(
    'Agents can use 1 brain on this Mac · sign in to use Cloud brains · no active agents',
  );
  expect(menuView(model('online'), options).summary).toBe(
    'Agents can use 1 brain · no active agents',
  );
});

test('menu rows carry the raw serving and sync state behind their wording', async () => {
  const { menuView } = await import('./view.ts');
  const sync = { phase: 'up-to-date' as const, pending: 0, lastSyncedAt: now, pauseReason: null };
  const view = menuView(
    {
      product: 'OpenKnowledge Cloud',
      agents: [],
      local: [{ id: 'l', name: 'l', path: '/p', serving: 'running', lastTouched: null }],
      cloud: {
        reach: 'online',
        projects: [
          { id: 'c', name: 'c', url: null, folder: '/h/c', sync, lastTouched: null },
          { id: 'd', name: 'd', url: null, folder: null, sync: null, lastTouched: null },
        ],
      },
      folders: [{ id: 'c', name: 'c', url: null, folder: '/h/c', sync, lastTouched: null }],
    },
    { home: '/h', now, platform: 'darwin', scheme: 'okc' },
  );
  expect(view.local.map((row) => [row.id, row.serving])).toEqual([['l', 'running']]);
  expect(view.cloud.map((row) => [row.id, row.sync])).toEqual([
    ['c', sync],
    ['d', null],
  ]);
});

test('agent recency reads active now under a minute, then minutes, then hours', () => {
  expect(agentRecency(now - 59_999, now)).toBe('active now');
  expect(agentRecency(now - 60_000, now)).toBe('1 min ago');
  expect(agentRecency(now - 59 * 60_000 - 59_999, now)).toBe('59 min ago');
  expect(agentRecency(now - 60 * 60_000, now)).toBe('1 h ago');
  expect(agentRecency(now - 5 * 60 * 60_000, now)).toBe('5 h ago');
});

test('a view built from folder bindings keeps synced folders even with no Cloud list', async () => {
  const { menuView } = await import('./view.ts');
  const { buildMenuModel } = await import('./model.ts');
  const options = { home: '/Users/me', now, platform: 'darwin', scheme: 'okc' };
  const sync = { phase: 'up-to-date' as const, pending: 0, lastSyncedAt: null, pauseReason: null };
  const input = {
    product: 'OpenKnowledge Cloud',
    activity: { agents: () => [], lastTouched: () => null },
    local: [],
    cloud: {
      reach: 'online' as const,
      origin: 'https://app.example',
      projects: [{ id: 'c1', name: 'Team KB', backendId: 'p1', selector: 'inkeep/Team KB' }],
    },
    folders: new Map([
      ['p1', { folder: '/Users/me/kb', sync }],
      ['p2', { folder: '/Users/me/work/design', sync: null }],
    ]),
  };
  const view = menuView(buildMenuModel(input), options);
  expect(view.folders).toEqual([
    {
      id: 'p2',
      name: 'design',
      folder: '~/work/design',
      sync: null,
      link: 'okc://open?brain=https%3A%2F%2Fapp.example%2Fbrains%2Fp2',
    },
    {
      id: 'c1',
      name: 'Team KB',
      folder: '~/kb',
      sync,
      link: 'okc://open?brain=https%3A%2F%2Fapp.example%2Fbrains%2Fp1',
    },
  ]);
  const unlisted = menuView(
    buildMenuModel({ ...input, cloud: { reach: 'offline', origin: null, projects: [] } }),
    options,
  );
  expect(unlisted.cloud).toEqual([]);
  expect(unlisted.folders.map((row) => [row.name, row.folder, row.link])).toEqual([
    ['design', '~/work/design', null],
    ['kb', '~/kb', null],
  ]);
});

test('agent rows carry when the agent last called and the project it was matched to', async () => {
  const { menuView } = await import('./view.ts');
  const { buildMenuModel } = await import('./model.ts');
  const agent = {
    id: 'client:a',
    name: 'Codex',
    clientName: null,
    lastSeen: now - 4 * 60_000,
    cwd: '/Users/me/research',
    pid: 7,
    inApp: false,
    threadId: null,
    projectSelector: null,
    projectId: 'local-research',
  };
  const view = menuView(
    buildMenuModel({
      product: 'OpenKnowledge Cloud',
      activity: { agents: () => [agent], lastTouched: () => null },
      local: [
        {
          id: 'local-research',
          name: 'research',
          path: '/Users/me/research',
          serving: 'idle',
          selector: null,
        },
      ],
      cloud: { reach: 'online', origin: null, projects: [] },
      folders: new Map(),
    }),
    { home: '/Users/me', now, platform: 'darwin', scheme: 'okc' },
  );
  expect(view.agents).toEqual([
    {
      id: 'client:a',
      name: 'Codex',
      clientName: null,
      seen: '4 min ago',
      folder: '~/research',
      pid: 7,
      inApp: false,
      link: null,
      lastSeen: now - 4 * 60_000,
      projectName: 'research',
    },
  ]);
});

test('a view carries the open project windows in the order the host reported them, and nothing else changes', async () => {
  const { menuView } = await import('./view.ts');
  const { buildMenuModel } = await import('./model.ts');
  const options = { home: '/Users/me', now, platform: 'darwin', scheme: 'okc' };
  const input = {
    product: 'OpenKnowledge Cloud',
    activity: { agents: () => [], lastTouched: () => null },
    local: [
      {
        id: 'l1',
        name: 'notes',
        path: '/Users/me/notes',
        serving: 'idle' as const,
        selector: null,
      },
    ],
    cloud: { reach: 'online' as const, origin: null, projects: [] },
    folders: new Map(),
  };
  const view = menuView(buildMenuModel({ ...input, openProjects: ['p2', 'l1'] }), options);
  expect(view.openProjects).toEqual(['p2', 'l1']);
  const { openProjects: _open, ...rest } = view;
  const legacy = menuView(buildMenuModel(input), options);
  expect('openProjects' in legacy).toBe(false);
  expect(rest).toEqual(legacy);
});

test('a held folder leads with its most important hold and counts the others', () => {
  const paused = (holds: readonly string[], pauseReason: MenuFolderSync['pauseReason'] = null) =>
    syncText({ phase: 'paused', pending: 0, lastSyncedAt: null, pauseReason, holds }, now);
  expect(paused(['batch-interrupted'])).toBe('Applying changes paused; check folder sync status');
  expect(paused(['branch-selection-required'])).toBe(
    'Sync the checked-out branch instead to resume',
  );
  expect(paused(['branch-mismatch', 'root-missing'], 'folder-missing')).toBe(
    'Folder not found; locate it to continue (+1 more)',
  );
  expect(paused(['bulk-review-required', 'root-missing', 'binding-disabled'])).toBe(
    'Folder still linked but paused; choose Stop syncing, then this folder again (+2 more)',
  );
  expect(paused(['state-repair-needed'], 'host-too-old')).toBe(
    'Update OpenKnowledge to keep syncing',
  );
  expect(paused(['state-repair-needed'])).toBe('Sync state needs repair');
  expect(paused([], 'disk-full')).toBe('Free up disk space to continue');
  expect(paused([], 'sync-state-outdated')).toBe('Needs a fresh copy from the cloud');
  expect(paused([], 'sync-state-damaged')).toBe('Sync records are damaged');
  expect(paused([])).toBe('Paused');
});

test('a held folder with no legacy reason still reads as a warning and stays visible offline', async () => {
  const { folderStatus, keepsFolderState, syncTone } = await import('./view.ts');
  const held: MenuFolderSync = {
    phase: 'paused',
    pending: 0,
    lastSyncedAt: null,
    pauseReason: null,
    holds: ['branch-mismatch'],
  };
  expect(syncTone(held)).toBe('warning');
  expect(keepsFolderState(held)).toBe(true);
  expect(folderStatus(held, true, now)).toBe('A repository is on a different branch');
  const bare: MenuFolderSync = { ...held, holds: [] };
  expect(syncTone(bare)).toBe('muted');
  expect(keepsFolderState(bare)).toBe(false);
  expect(folderStatus(bare, true, now)).toBe('Offline');
  expect(folderStatus(bare, false, now)).toBe('Paused');
});

test('a folder only waiting to register reads as connecting; a refusal on the same hold, or any other hold or pause, does not', async () => {
  const { folderStatus, keepsFolderState, syncTone } = await import('./view.ts');
  const notRegistered = { since: 1, detail: { cause: 'folder-sync-unregistered' } };
  const refused = { since: 2, detail: { cause: 'folder-sync-forbidden' } };
  type Cause = typeof notRegistered;
  const access = (causes: readonly Cause[], listed = true) => ({
    kind: 'access-unavailable',
    since: causes[0]?.since ?? 1,
    detail: causes[0]?.detail ?? {},
    ...(listed ? { causes } : {}),
  });
  const projected = (
    holds: readonly { kind: string; since: number; detail: Record<string, string> }[],
    pauseReason: MenuFolderSync['pauseReason'] = null,
    phase: MenuFolderSync['phase'] = 'paused',
  ) =>
    menuFolderSync({
      stuck: [],
      phase,
      pending: 0,
      pauseReason,
      lastSyncedAt: null,
      safety: { bindingId: 'b', generation: 1, phase: 'paused', rescanRequired: false, holds },
    });

  for (const waiting of [
    projected([access([notRegistered])]),
    projected([access([notRegistered], false)]),
  ]) {
    expect(waiting).toMatchObject({ holds: ['access-unavailable'], connecting: true });
    expect(syncText(waiting, now)).toBe('Connecting');
    expect(syncTone(waiting)).toBe('muted');
    expect(keepsFolderState(waiting)).toBe(false);
    expect(folderStatus(waiting, false, now)).toBe('Connecting');
    expect(folderStatus(waiting, true, now)).toBe('Offline');
  }

  for (const causes of [[notRegistered, refused], [refused, notRegistered], [refused]]) {
    const held = projected([access(causes)]);
    expect(held.connecting).toBe(false);
    expect(syncText(held, now)).toBe('Access to this brain is unavailable');
    expect(syncTone(held)).toBe('warning');
    expect(keepsFolderState(held)).toBe(true);
  }

  const withBranch = projected([
    access([notRegistered]),
    { kind: 'branch-mismatch', since: 3, detail: {} },
  ]);
  expect(withBranch.connecting).toBe(false);
  expect(syncText(withBranch, now)).not.toBe('Connecting');
  expect(keepsFolderState(withBranch)).toBe(true);

  const missing = projected(
    [access([notRegistered]), { kind: 'root-missing', since: 1, detail: { cause: 'absent' } }],
    'folder-missing',
  );
  expect(missing.connecting).toBe(false);
  expect(syncText(missing, now)).toBe('Folder not found; locate it to continue (+1 more)');

  const signedOut = projected([access([notRegistered])], 'signed-out');
  expect(signedOut.connecting).toBe(false);
  expect(syncText(signedOut, now)).not.toBe('Connecting');

  const failed = projected([access([notRegistered])], null, 'error');
  expect(failed.connecting).toBe(false);
  expect(syncText(failed, now)).toBe('Needs attention');
});

test('a change batch only waiting for the cloud to register keeps its own text without a warning; an unknown sent outcome, a review or a pause beside it still warns', async () => {
  const { folderStatus, keepsFolderState, syncTone } = await import('./view.ts');
  const registration = {
    since: 1,
    detail: { pending: 0, registrations: 1, cause: 'batch-registration' },
  };
  const sent = { since: 2, detail: { pending: 2 } };
  const outcome = (causes: readonly (typeof registration | typeof sent)[]) => ({
    kind: 'outcome-checking',
    since: causes[0]?.since ?? 1,
    detail: causes[0]?.detail ?? {},
    causes,
  });
  const projected = (
    holds: readonly { kind: string; since: number; detail: Record<string, string | number> }[],
    pauseReason: MenuFolderSync['pauseReason'] = null,
  ) =>
    menuFolderSync({
      stuck: [],
      phase: 'paused',
      pending: 0,
      pauseReason,
      lastSyncedAt: null,
      safety: { bindingId: 'b', generation: 1, phase: 'paused', rescanRequired: false, holds },
    });

  const waiting = projected([outcome([registration])]);
  expect(waiting).toMatchObject({
    holds: ['outcome-checking'],
    registrationPending: true,
    connecting: true,
  });
  expect(syncText(waiting, now)).toBe('Waiting for the cloud to register changes');
  expect(syncTone(waiting)).toBe('muted');
  expect(keepsFolderState(waiting)).toBe(false);
  expect(folderStatus(waiting, false, now)).toBe('Waiting for the cloud to register changes');
  expect(folderStatus(waiting, true, now)).toBe('Offline');

  for (const [held, text] of [
    [projected([outcome([sent])]), 'Checking whether earlier changes were applied'],
    [projected([outcome([registration, sent])]), 'Checking whether earlier changes were applied'],
    [projected([outcome([sent, registration])]), 'Checking whether earlier changes were applied'],
    [
      projected([outcome([registration]), { kind: 'bulk-review-required', since: 3, detail: {} }]),
      'Waiting for the cloud to register changes (+1 more)',
    ],
    [projected([outcome([registration]), { kind: 'branch-mismatch', since: 3, detail: {} }]), null],
    [projected([outcome([registration])], 'disk-full'), null],
  ] as const) {
    expect(held.connecting).toBe(false);
    if (text !== null) expect(syncText(held, now)).toBe(text);
    expect(syncTone(held)).toBe('warning');
    expect(keepsFolderState(held)).toBe(true);
  }
});

test('registration-only background status does not imply any operation was sent', () => {
  const sync = {
    phase: 'paused' as const,
    pending: 0,
    lastSyncedAt: null,
    pauseReason: null,
    holds: ['outcome-checking'],
    registrationPending: true,
  };
  expect(syncText(sync, now)).toBe('Waiting for the cloud to register changes');
  expect(syncText({ ...sync, registrationPending: false }, now)).toBe(
    'Checking whether earlier changes were applied',
  );
});

test('the host projection carries registration-only waits and keeps mixed sent outcomes distinct', () => {
  const registration = {
    since: 1,
    detail: { pending: 0, registrations: 1, cause: 'batch-registration' },
  };
  const sent = { since: 1, detail: { pending: 2 } };
  const state = (
    causes: readonly (typeof registration)[] | readonly (typeof registration | typeof sent)[],
  ) =>
    menuFolderSync({
      stuck: [],
      phase: 'paused',
      pending: 0,
      pauseReason: null,
      lastSyncedAt: null,
      safety: {
        bindingId: 'b',
        generation: 1,
        phase: 'paused',
        rescanRequired: false,
        holds: [{ kind: 'outcome-checking', ...registration, causes }],
      },
    });
  const waiting = state([registration]);
  expect(waiting).toMatchObject({ holds: ['outcome-checking'], registrationPending: true });
  expect(syncText(waiting, now)).toBe('Waiting for the cloud to register changes');
  const mixed = state([registration, sent]);
  expect(mixed.registrationPending).toBe(false);
  expect(syncText(mixed, now)).toBe('Checking whether earlier changes were applied');
  expect(state([{ since: 1, detail: { pending: 0 } }]).registrationPending).toBe(false);
});

test('a local start failure shows its own message when it names the cause, generic copy when it does not, and nothing when the brain can still open', () => {
  const message = 'The local identity file /Users/me/field-notes/principal.json cannot be read.';
  const generic = 'OpenKnowledge couldn’t start it. Open it to try again.';
  const expected = [
    ['project-open-refused', message],
    ['project-folder-copy', message],
    ['project-open-elsewhere', message],
    ['project-database-missing', message],
    ['project-converted', message],
    ['other-channel-holder', message],
    ['stale-lock-holder', message],
    ['holder-stop-refused', message],
    ['holder-changed', message],
    ['project-not-found', message],
    ['project-folder-missing', message],
    ['project-folder-changed', message],
    ['start-timeout', generic],
    ['spawn-error', generic],
    ['canceled', null],
    ['older-server-stopping', null],
    ['crash-loop', null],
  ] as const;
  expect(expected.map(([kind]) => [kind, localStartProblem({ kind, message })])).toEqual(expected);
});

test('an unexplained local start failure never shows its exit code', () => {
  const message = 'Project server exited with code 1 before it was ready';
  for (const kind of ['start-timeout', 'spawn-error'] as const) {
    const shown = localStartProblem({ kind, message });
    expect(shown).not.toBeNull();
    expect(shown).not.toContain(message);
    expect(shown).not.toMatch(/\bcode \d+\b/);
  }
});
