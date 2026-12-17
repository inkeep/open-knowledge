import { AGENT_ASKS_USER } from '@inkeep/openknowledge-core/brain-discovery';
import { type StartAtLogin, StartAtLoginSchema } from '@inkeep/openknowledge-core/local-api';
import {
  BACKGROUND_COPY,
  backgroundCopy,
  type CloudReach,
  type HoldKind,
  type MenuServingState,
  type MenuTone,
  type MenuView,
  type ProcessLifetime,
} from '@inkeep/openknowledge-core/server';
import { z } from 'zod';
import { brainCliProduct } from '../brain/running-product.ts';
import { printableText } from './printable-text.ts';
import { startAtLoginLabel } from './start-at-login.ts';

type McpState = NonNullable<MenuView['mcp']>['state'];

const SERVING_TEXT = {
  running: 'running',
  starting: 'starting',
  crashed: 'stopped unexpectedly',
  idle: null,
  stopped: null,
} as const satisfies Record<MenuServingState, string | null>;

const REACH_TEXT = {
  online: 'signed in · online',
  offline: 'offline',
  'signed-out': 'not signed in',
  unknown: 'checking',
} as const satisfies Record<CloudReach, string>;

const MCP_TEXT = {
  ready: 'ready',
  'port-in-use': 'port in use',
} as const satisfies Record<McpState, string>;

const HOLD_TEXT = {
  app: () => 'the app',
  icon: (_count, platform) => (platform === 'darwin' ? 'the menu bar icon' : 'the tray icon'),
  call: (count) => (count === 1 ? 'a call in progress' : `${count} calls in progress`),
  upload: (count) =>
    count === 1 ? 'an upload still transferring' : `${count} uploads still transferring`,
  'folder-edit': (count) =>
    count === 1 ? 'a folder edit not yet saved' : `folder edits not yet saved in ${count} folders`,
  sync: (count) =>
    count === 1 ? 'a command keeping folders in sync' : `${count} commands keeping folders in sync`,
} as const satisfies Record<HoldKind, (count: number, platform: NodeJS.Platform) => string>;

const isHoldKind = (kind: string): kind is HoldKind => Object.hasOwn(HOLD_TEXT, kind);

export const reportedHoldsSchema = z.array(
  z.strictObject({ kind: z.string(), count: z.number().int().positive() }),
);

type ReportedHolds = z.infer<typeof reportedHoldsSchema>;

export const reportedIconSchema = z
  .strictObject({ on: z.boolean(), showing: z.boolean() })
  .nullable();

type ReportedIcon = z.infer<typeof reportedIconSchema>;

export const reportedStartAtLoginSchema = StartAtLoginSchema.nullable();

export type ReportedStartAtLogin = {
  readonly chosen: StartAtLogin['chosen'];
  readonly system: StartAtLogin['system'] | null;
};

const START_AT_LOGIN_SYSTEM_TEXT: Readonly<Record<string, string>> = {
  registered: 'registered',
  not_registered: 'not registered',
  needs_approval: 'needs approval in System Settings',
};

export function startAtLoginPsLine(
  startAtLogin: ReportedStartAtLogin,
  platform: NodeJS.Platform,
): readonly [string, string] {
  const system =
    startAtLogin.system === null
      ? 'system not asked'
      : (START_AT_LOGIN_SYSTEM_TEXT[startAtLogin.system] ?? 'system could not be read');
  return [
    'Start at login',
    `${(startAtLoginLabel(startAtLogin.chosen, platform) ?? 'Unknown').toLowerCase()} · ${system}`,
  ];
}

function iconLabel(platform: NodeJS.Platform): string {
  return platform === 'darwin' ? 'Menu bar icon' : 'Tray icon';
}

function iconText(icon: NonNullable<ReportedIcon>): string {
  if (!icon.on) return icon.showing ? 'off · showing' : 'off';
  return icon.showing ? 'on · showing' : 'on · not showing';
}

function holdText({ kind, count }: ReportedHolds[number], platform: NodeJS.Platform): string {
  return isHoldKind(kind) ? HOLD_TEXT[kind](count, platform) : `${kind} (${count})`;
}

function waitText(ms: number): string {
  return `the wait after its last call or start, ${ms < 60_000 ? 'less than a minute' : `${Math.ceil(ms / 60_000)} min`} more`;
}

const ENDING_TEXT: Readonly<Record<string, string>> = { idle: 'nothing was using it' };

const TONES = {
  active: true,
  ok: true,
  syncing: true,
  warning: true,
  muted: true,
} as const satisfies Record<MenuTone, true>;

const keys = <T extends string>(table: Record<T, unknown>) => Object.keys(table) as [T, ...T[]];

const syncSchema = z.object({
  phase: z.string(),
  pending: z.number(),
  lastSyncedAt: z.number().nullable(),
  pauseReason: z.string().nullable(),
  holds: z.array(z.string()).optional(),
  registrationPending: z.boolean().optional(),
  connecting: z.boolean().optional(),
  retrying: z.boolean().optional(),
});

const rowSchema = z.object({
  id: z.string(),
  name: z.string(),
  detail: z.string(),
  status: z.string(),
  tone: z.enum(keys(TONES)),
  serving: z.enum(keys(SERVING_TEXT)).optional(),
  startProblem: z.string().optional(),
  bound: z.boolean().optional(),
  sync: syncSchema.nullable().optional(),
});

export const menuViewSchema = z.object({
  summary: z.string(),
  reach: z.enum(keys(REACH_TEXT)),
  mcp: z
    .object({ state: z.enum(keys(MCP_TEXT)), localUrl: z.string().nullable(), agents: z.number() })
    .optional(),
  local: z.array(rowSchema),
  cloud: z.array(rowSchema),
  agents: z
    .array(
      z.object({
        name: z.string(),
        folder: z.string(),
        pid: z.number().nullable(),
        seen: z.string(),
        inApp: z.boolean(),
        place: z.string().optional(),
      }),
    )
    .default([]),
});

export type PsView = z.infer<typeof menuViewSchema>;
type PsRow = PsView['local'][number];

interface CloudPsServer {
  readonly name: string;
  readonly pid: number | null;
  readonly port: string | null;
}

export interface CloudPsRunning {
  readonly version: string;
  readonly pid: number;
  readonly url: string;
  readonly directUrls: 'enabled' | 'disabled';
  readonly startedAt: string | null;
  readonly view: PsView;
  readonly servers: readonly CloudPsServer[];
  readonly holds: ReportedHolds;
  readonly icon: ReportedIcon;
  readonly startAtLogin: ReportedStartAtLogin | null;
  readonly lifetime: ProcessLifetime;
}

function since(iso: string | null, now: number): string | null {
  if (iso === null) return null;
  const minutes = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  if (Number.isNaN(minutes)) return null;
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / (24 * 60))} d`;
}

function columns(rows: readonly (readonly string[])[], indent = '  '): string[] {
  const cleaned = rows.map((row) => row.map(printableText));
  const widths: number[] = [];
  for (const row of cleaned)
    row.forEach((cell, at) => {
      widths[at] = Math.max(widths[at] ?? 0, cell.length);
    });
  return cleaned.map(
    (row) =>
      indent +
      row
        .map((cell, at) => (at === row.length - 1 ? cell : cell.padEnd(widths[at] ?? 0)))
        .join('   ')
        .trimEnd(),
  );
}

function isBound(row: PsRow): boolean {
  return row.bound ?? (row.sync !== undefined && row.sync !== null);
}

function folders(view: PsView): readonly PsRow[] {
  return view.cloud.filter(isBound);
}

function runningLocal(view: PsView): readonly PsRow[] {
  return view.local.filter(
    (row) => row.serving !== undefined && SERVING_TEXT[row.serving] !== null,
  );
}

function localAttention(view: PsView): readonly (PsRow & { readonly startProblem: string })[] {
  return view.local.filter(
    (row): row is PsRow & { readonly startProblem: string } => row.startProblem !== undefined,
  );
}

export function cloudPsJson(running: CloudPsRunning): Record<string, unknown> {
  const { view } = running;
  const servers = new Map(running.servers.map((server) => [server.name, server]));
  return {
    running: true,
    version: running.version,
    pid: running.pid,
    url: running.url,
    directUrls: running.directUrls,
    startedAt: running.startedAt,
    holds: running.holds,
    icon: running.icon,
    startAtLogin: running.startAtLogin,
    lifetime: running.lifetime,
    ...(running.lifetime.state === 'ending' ? { stopping: { pid: running.pid } } : {}),
    mcp: view.mcp ?? null,
    cloud: view.reach,
    folders: folders(view).map((row) => ({
      id: row.id,
      name: row.name,
      detail: row.detail,
      status: row.status,
      attention: row.tone === 'warning',
      sync: row.sync ?? null,
    })),
    localBrains: runningLocal(view).map((row) => ({
      id: row.id,
      name: row.name,
      serving: row.serving,
      pid: servers.get(row.name)?.pid ?? null,
      port: servers.get(row.name)?.port ?? null,
    })),
    localAttention: localAttention(view).map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      startProblem: row.startProblem,
    })),
    agents: view.agents,
    cloudOnly: view.cloud.filter((row) => !isBound(row)).length,
  };
}

export function renderCloudPs(
  running: CloudPsRunning,
  command: string,
  now: number,
  platform: NodeJS.Platform = process.platform,
): string {
  const { view } = running;
  const up = since(running.startedAt, now);
  const { lifetime } = running;
  const ending = lifetime.state === 'ending' ? ENDING_TEXT[lifetime.reason] : undefined;
  const lines = [
    `Background process   ${lifetime.state === 'ending' ? 'ending' : 'running'}${ending === undefined ? '' : ` · ${ending}`} · ${running.version} · pid ${running.pid}${up === null ? '' : ` · up ${up}`}`,
  ];
  const keeping = [
    ...running.holds.map((hold) => holdText(hold, platform)),
    ...(lifetime.state === 'serving' && lifetime.waitEndsInMs > 0
      ? [waitText(lifetime.waitEndsInMs)]
      : []),
  ];
  const status: string[][] = [];
  if (view.mcp !== undefined && lifetime.state !== 'ending')
    status.push([
      'MCP server',
      `${MCP_TEXT[view.mcp.state]} at ${view.mcp.localUrl ?? running.url} · ${view.mcp.agents} active ${view.mcp.agents === 1 ? 'agent' : 'agents'}`,
    ]);
  if (running.directUrls === 'disabled')
    status.push(['', 'its usual port was busy, so direct URLs are off']);
  status.push(['Cloud', REACH_TEXT[view.reach]]);
  if (running.icon !== null) status.push([iconLabel(platform), iconText(running.icon)]);
  if (running.startAtLogin !== null)
    status.push([...startAtLoginPsLine(running.startAtLogin, platform)]);
  lines.push(...columns(status));

  lines.push(
    '',
    'Kept running by',
    ...(keeping.length === 0 ? ['  nothing right now'] : keeping.map((line) => `  ${line}`)),
  );

  const synced = folders(view);
  const attention = synced.filter((row) => row.tone === 'warning').length;
  if (attention > 0)
    lines.push(
      '',
      `${attention} synced ${attention === 1 ? 'folder needs' : 'folders need'} attention.`,
    );

  if (synced.length > 0)
    lines.push(
      '',
      'Synced folders',
      ...columns(synced.map((row) => [row.name, row.detail, row.status])),
    );

  const failed = localAttention(view);
  if (failed.length > 0)
    lines.push(
      '',
      'Local brains that need attention',
      ...columns(failed.map((row) => [row.name, row.startProblem])),
    );

  const local = runningLocal(view);
  if (local.length > 0) {
    const servers = new Map(running.servers.map((server) => [server.name, server]));
    lines.push(
      '',
      'Local brains running here',
      ...columns(
        local.map((row) => {
          const server = servers.get(row.name);
          return [
            row.name,
            row.serving === undefined ? '' : (SERVING_TEXT[row.serving] ?? ''),
            server?.pid == null ? '' : `pid ${server.pid}`,
            server?.port == null ? '' : `port ${server.port}`,
          ];
        }),
      ),
    );
  }

  lines.push('', BACKGROUND_COPY.agentsHeading);
  lines.push(
    ...(view.agents.length === 0
      ? [`  ${BACKGROUND_COPY.noAgents}`]
      : columns(
          view.agents.map((agent) => [
            agent.name,
            agent.place === undefined
              ? agent.folder
              : backgroundCopy('rowLine', { label: agent.folder, detail: agent.place }),
            agent.pid === null ? '' : `pid ${agent.pid}`,
            agent.seen,
          ]),
        )),
  );

  const cloudOnly = view.cloud.filter((row) => !isBound(row)).length;
  if (cloudOnly > 0)
    lines.push(
      '',
      `${cloudOnly} Cloud ${cloudOnly === 1 ? 'brain runs' : 'brains run'} nothing here; agents reach ${cloudOnly === 1 ? 'it' : 'them'} through the MCP server.`,
    );
  lines.push(
    '',
    `More detail: ${command} ps --verbose`,
    `Stop every local brain's server ${brainCliProduct().productName} runs: ${command} stop all. ${AGENT_ASKS_USER}`,
  );
  return lines.join('\n');
}
