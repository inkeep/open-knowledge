import { posix } from 'node:path';
import { AGENT_ASKS_USER } from '@inkeep/openknowledge-core/brain-discovery';
import {
  DESKTOP_PRODUCTS,
  type DesktopProduct,
} from '@inkeep/openknowledge-core/constants/product';
import { resolveHelperBundleBinary } from '@inkeep/openknowledge-core/helper-bundle';
import {
  BRAIN_CHECK_PROCESS_KIND,
  HOST_CHILD_ARG_PREFIX,
  type HoldWait,
  type HostProcessKind,
  type RegisteredProcess,
  type ReportedHostProcess,
} from '@inkeep/openknowledge-core/server';
import { type ProcessTableRow, stopProcessCommand } from '@inkeep/openknowledge-server';
import type { RegisteredHold } from '../background-host/registry/end-registered.ts';
import { brainCliProduct } from '../brain/running-product.ts';
import { BRAIN_CHECK_HELPER_COMMAND } from '../brain-checks/helper-command.ts';
import { NPM_PACKAGES } from '../npm-package.ts';
import {
  leftoverName,
  leftoverPlace,
  stopAgainText,
  undeterminedLeftoversText,
  unreadRegistryCause,
} from './host.ts';

interface ListedProcess {
  readonly pid: number;
  readonly role: ReportedHostProcess['kind'] | 'menu-bar' | 'tray' | 'pipe';
  readonly brain?: string;
  readonly startedAt?: string;
  readonly command?: string;
}

interface StoppableOrphan {
  readonly pid: number;
  readonly kind: Exclude<HostProcessKind, 'gateway-host'>;
  readonly command: string;
  readonly hostPid: number | null;
  readonly cleanup: 'offered';
}

interface BrainCheckOrphan {
  readonly pid: number;
  readonly kind: typeof BRAIN_CHECK_PROCESS_KIND;
  readonly command: string;
  readonly hostPid: number;
  readonly cleanup: 'information-only';
}

type OrphanProcess = StoppableOrphan | BrainCheckOrphan;

interface OtherHost {
  readonly pid: number;
  readonly role: 'gateway-host';
  readonly command: string;
}

interface LeftoverBase {
  readonly pid: number;
  readonly kind: HostProcessKind;
  readonly brain?: string;
  readonly brainRoot?: string;
  readonly command?: string;
  readonly hostPid?: number;
  readonly startTimeUnknown?: true;
}

export type LeftoverEntry = LeftoverBase &
  (
    | { readonly reason?: undefined; readonly endManually?: undefined }
    | { readonly reason: string; readonly endManually: boolean; readonly wait?: HoldWait }
  );

export interface LeftoversJson {
  readonly leftovers: readonly LeftoverEntry[];
  readonly leftoversScan: 'complete' | { readonly undetermined: string };
}

interface CloudProcessList {
  readonly host: ListedProcess | null;
  readonly children: readonly ListedProcess[];
  readonly ui: readonly ListedProcess[];
  readonly pipes: readonly ListedProcess[];
  readonly otherHosts: readonly OtherHost[];
  readonly orphans: readonly OrphanProcess[];
  readonly killCommand: string | null;
  readonly scan: 'complete' | 'unavailable';
}

export interface ClassifiedCloudProcesses {
  readonly list: CloudProcessList;
  readonly leftovers: LeftoversJson;
  readonly manual: readonly (StoppableOrphan | LeftoverEntry)[];
  readonly stoppingHost: number | null;
}

export function leftoverEntry(
  entry: RegisteredProcess,
  startTimeUnknown: boolean,
  hold: RegisteredHold | null,
  command?: string,
): LeftoverEntry {
  const base: LeftoverBase = {
    pid: entry.pid,
    kind: entry.kind,
    ...(entry.project ? { brain: entry.project } : {}),
    ...(entry.projectRoot ? { brainRoot: entry.projectRoot } : {}),
    ...(command === undefined ? {} : { command }),
    hostPid: entry.hostPid,
    ...(startTimeUnknown ? { startTimeUnknown: true as const } : {}),
  };
  return hold === null
    ? base
    : {
        ...base,
        reason: hold.reason,
        endManually: hold.endManually,
        ...(hold.wait === undefined ? {} : { wait: hold.wait }),
      };
}

function holdOf(entry: LeftoverEntry): RegisteredHold | undefined {
  return entry.reason === undefined
    ? undefined
    : {
        reason: entry.reason,
        endManually: entry.endManually,
        ...(entry.wait === undefined ? {} : { wait: entry.wait }),
      };
}

const CLI_ENTRY_TOKEN = String.raw`(?:^|\s)\S*cli\.(?:mjs|ts)\s+`;
const HOST_ARGV = new RegExp(`${CLI_ENTRY_TOKEN}host\\s+--host-kind(?:\\s|=)`);
const FOLDER_SYNC_ARGV = new RegExp(`${CLI_ENTRY_TOKEN}host\\s+folder-sync(?:\\s|$)`);
const CHILD_ARGV = new RegExp(`${CLI_ENTRY_TOKEN}start\\s+${HOST_CHILD_ARG_PREFIX}\\d+(?:\\s|$)`);
const BACKGROUND_FLAG = /\s--background(?:\s|$)/;
const MCP_ARGV = /\smcp(?:\s|$)/;
const SHELL_WRAPPER = /^(?:\S*\/)?(?:sh|bash|zsh|dash)\s/;

const BRAIN_CHECK_ARGS = new RegExp(
  String.raw`^((?:[^/]+/)*(?:dist/cli\.mjs|packages/cli/src/bin\.ts)) ${BRAIN_CHECK_HELPER_COMMAND}(?: ${HOST_CHILD_ARG_PREFIX}([1-9]\d*))?$`,
);
const helperRuntimes = () =>
  new Set(['node', 'electron', 'Electron', brainCliProduct().linuxExecutableName]);
const PACKAGED_CLIS = NPM_PACKAGES.map(
  (name) => `/Contents/Resources/app.asar.unpacked/node_modules/${name}/dist/cli.mjs`,
);

function matchesBrainCheckRuntime(runtime: string, entry: string): boolean {
  const { productName } = brainCliProduct();
  const packagedCli = PACKAGED_CLIS.find((suffix) => entry.endsWith(suffix));
  if (packagedCli) {
    const app = `${entry.slice(0, -packagedCli.length)}/Contents/MacOS/${productName}`;
    if (runtime === app || runtime === resolveHelperBundleBinary(app)) return true;
  }
  const name = posix.basename(runtime);
  return (
    helperRuntimes().has(name) &&
    (runtime === name || runtime.startsWith('/')) &&
    [runtime, entry].every((path) =>
      path
        .split('/')
        .every((part) => !/\s/.test(part) || part === productName || part === `${productName}.app`),
    )
  );
}

type ProductNameKey = 'productName' | 'linuxExecutableName' | 'cliCommandName';

const TRAY_NAMES: readonly ProductNameKey[] = ['productName', 'linuxExecutableName'];
const PIPE_NAMES: readonly ProductNameKey[] = ['productName', 'cliCommandName'];

function productNamedIn(
  command: string,
  keys: readonly ProductNameKey[],
): DesktopProduct | undefined {
  const named = Object.values(DESKTOP_PRODUCTS).flatMap((product) =>
    keys
      .map((key) => product[key])
      .filter((name) => command.includes(name))
      .map((name) => ({ product, length: name.length })),
  );
  return named.sort((a, b) => b.length - a.length)[0]?.product;
}

function hostChildMarker(command: string): number | null {
  const at = command.indexOf(HOST_CHILD_ARG_PREFIX);
  if (at === -1) return null;
  const match = /^(\d+)/.exec(command.slice(at + HOST_CHILD_ARG_PREFIX.length));
  return match ? Number.parseInt(match[1] ?? '', 10) : null;
}

function brainCheckLaunch(command: string): { readonly hostPid: number | null } | null {
  const [runtime, args, extra] = command.split(' /', 3);
  if (!runtime || !args || extra !== undefined) return null;
  const match = BRAIN_CHECK_ARGS.exec(args);
  if (!match?.[1] || !matchesBrainCheckRuntime(runtime, `/${match[1]}`)) return null;
  if (match[2] === undefined) return { hostPid: null };
  const hostPid = Number(match[2]);
  return Number.isSafeInteger(hostPid) ? { hostPid } : null;
}

function leftoverList(entries: readonly Parameters<typeof leftoverName>[0][]) {
  return entries.map((entry) => leftoverName(entry)).join(', ');
}

function whatEnds(endable: readonly LeftoverEntry[], shown: number): string[] {
  if (endable.length === 0) return [];
  const subject =
    endable.length < shown ? leftoverList(endable) : endable.length === 1 ? 'it' : 'them';
  return [`\`${brainCliProduct().cliCommandName} stop all\` ends ${subject}.`];
}

function partitionLeftovers(entries: readonly LeftoverEntry[]): {
  readonly endable: LeftoverEntry[];
  readonly manual: LeftoverEntry[];
} {
  const unheld = (entry: LeftoverEntry) =>
    holdOf(entry) === undefined && entry.startTimeUnknown !== true;
  return {
    endable: entries.filter((entry) => unheld(entry) && entry.kind === 'project-server'),
    manual: entries.filter(
      (entry) =>
        (unheld(entry) && entry.kind !== 'project-server') ||
        (holdOf(entry)?.endManually ?? entry.startTimeUnknown === true),
    ),
  };
}

export function leftoversText(found: readonly LeftoverEntry[]): string {
  if (found.length === 0) return '';
  const { endable, manual } = partitionLeftovers(found);
  const unverified = found.filter(
    (entry) => entry.reason === undefined && entry.startTimeUnknown === true,
  );
  const held = found.flatMap((entry) =>
    entry.reason === undefined ? [] : [`${leftoverName(entry)} (${entry.reason})`],
  );
  const endText = whatEnds(endable, found.length)
    .map((sentence) => ` ${sentence}`)
    .join('');
  const unverifiedText =
    unverified.length === 0
      ? ''
      : ` ${leftoverList(unverified)} could not be verified, so ${unverified.length === 1 ? 'it stays' : 'they stay'} running.`;
  const heldText =
    held.length === 0 ? '' : ` ${held.join(', ')} ${held.length === 1 ? 'stays' : 'stay'} running.`;
  const killText =
    manual.length === 0
      ? ''
      : ` Check each one, then run: \`${stopProcessCommand(manual.map((entry) => entry.pid))}\`.`;
  const again = stopAgainText(found);
  const gitText = again === null ? '' : ` ${again}`;
  return `\n\n${found.length} background process${found.length === 1 ? ' from an earlier run is' : 'es from an earlier run are'} still running: ${leftoverList(found)}.${endText}${unverifiedText}${heldText}${killText}${gitText} ${AGENT_ASKS_USER}`;
}

function orphanKind(command: string): HostProcessKind | null {
  if (SHELL_WRAPPER.test(command)) return null;
  if (HOST_ARGV.test(command)) return 'gateway-host';
  if (FOLDER_SYNC_ARGV.test(command)) return 'folder-sync';
  if (CHILD_ARGV.test(command)) return 'project-server';
  return null;
}

export function classifyCloudProcesses(input: {
  readonly table: readonly ProcessTableRow[] | null;
  readonly self: { readonly pid: number; readonly uid: number | undefined };
  readonly host:
    | readonly ReportedHostProcess[]
    | 'none'
    | { readonly unverified: number }
    | { readonly stopping: number };
  readonly registered?: readonly RegisteredProcess[];
  readonly unverified?: readonly RegisteredProcess[];
  readonly readIssues?: readonly string[];
  readonly hold: (entry: RegisteredProcess) => RegisteredHold | null;
}): ClassifiedCloudProcesses {
  const product = brainCliProduct();
  const hostProcesses: readonly ReportedHostProcess[] = Array.isArray(input.host) ? input.host : [];
  const stoppingHost =
    typeof input.host === 'object' && 'stopping' in input.host ? input.host.stopping : null;
  const unlistedHost =
    typeof input.host === 'object' && 'unverified' in input.host
      ? input.host.unverified
      : stoppingHost;
  const reported = new Map(hostProcesses.map((entry) => [entry.pid, entry]));
  const hostEntry = hostProcesses.find((entry) => entry.kind === 'gateway-host') ?? null;
  const byPid = new Map((input.table ?? []).map((row) => [row.pid, row]));
  const listed = (entry: ReportedHostProcess): ListedProcess => {
    const row = byPid.get(entry.pid);
    const matches =
      row &&
      (entry.kind !== BRAIN_CHECK_PROCESS_KIND ||
        (row.uid === input.self.uid &&
          row.ppid === hostEntry?.pid &&
          brainCheckLaunch(row.command)?.hostPid === row.ppid));
    return {
      pid: entry.pid,
      role: entry.kind,
      ...(entry.project ? { brain: entry.project } : {}),
      startedAt: entry.startedAt,
      ...(matches ? { command: row.command } : {}),
    };
  };
  const ui: ListedProcess[] = [];
  const pipes: ListedProcess[] = [];
  const leftovers: LeftoverEntry[] = [];
  const otherHosts: OtherHost[] = [];
  const orphans: OrphanProcess[] = [];
  const unreported: ListedProcess[] = [];
  const runningHosts = new Set(
    (input.table ?? [])
      .filter((row) => row.pid !== hostEntry?.pid && orphanKind(row.command) === 'gateway-host')
      .map((row) => row.pid),
  );
  const menuBar = `/Contents/Library/LoginItems/${product.productName} Menu.app/Contents/MacOS/${product.productName}`;
  const unverified = new Set((input.unverified ?? []).map((entry) => entry.pid));
  for (const entry of [...(input.registered ?? []), ...(input.unverified ?? [])]) {
    if (entry.pid === input.self.pid || reported.has(entry.pid)) continue;
    leftovers.push(
      leftoverEntry(
        entry,
        unverified.has(entry.pid),
        unlistedHost === null ? input.hold(entry) : null,
        byPid.get(entry.pid)?.command,
      ),
    );
  }
  const registered = new Set(leftovers.map((entry) => entry.pid));
  for (const row of input.table ?? []) {
    if (
      row.pid === input.self.pid ||
      row.pid === unlistedHost ||
      reported.has(row.pid) ||
      registered.has(row.pid)
    )
      continue;
    const helper = brainCheckLaunch(row.command);
    if (helper) {
      if (row.uid !== input.self.uid) continue;
      if (row.ppid === hostEntry?.pid) {
        if (helper.hostPid === null || helper.hostPid === row.ppid)
          unreported.push({ pid: row.pid, role: BRAIN_CHECK_PROCESS_KIND, command: row.command });
      } else if (
        helper.hostPid !== null &&
        helper.hostPid !== row.ppid &&
        row.ppid !== unlistedHost &&
        helper.hostPid !== unlistedHost &&
        !runningHosts.has(row.ppid) &&
        !runningHosts.has(helper.hostPid)
      ) {
        orphans.push({
          pid: row.pid,
          kind: BRAIN_CHECK_PROCESS_KIND,
          command: row.command,
          hostPid: helper.hostPid,
          cleanup: 'information-only',
        });
      }
      continue;
    }
    const kind = orphanKind(row.command);
    if (kind !== null && hostEntry !== null && row.ppid === hostEntry.pid) {
      unreported.push({
        pid: row.pid,
        role: kind === 'folder-sync' ? 'folder-sync' : 'project-server',
        command: row.command,
      });
      continue;
    }
    if (
      kind !== null &&
      kind !== 'gateway-host' &&
      (runningHosts.has(row.ppid) || runningHosts.has(hostChildMarker(row.command) ?? -1))
    )
      continue;
    if (kind !== null) {
      if (input.self.uid !== undefined && row.uid !== input.self.uid) continue;
      if (kind === 'gateway-host')
        otherHosts.push({ pid: row.pid, role: kind, command: row.command });
      else
        orphans.push({
          pid: row.pid,
          kind,
          command: row.command,
          hostPid: hostChildMarker(row.command),
          cleanup: 'offered',
        });
      continue;
    }
    if (row.command.includes(menuBar))
      ui.push({ pid: row.pid, role: 'menu-bar', command: row.command });
    else if (
      productNamedIn(row.command, TRAY_NAMES) === product &&
      BACKGROUND_FLAG.test(row.command)
    )
      ui.push({ pid: row.pid, role: 'tray', command: row.command });
    else if (
      productNamedIn(row.command, PIPE_NAMES) === product &&
      MCP_ARGV.test(row.command) &&
      !SHELL_WRAPPER.test(row.command)
    )
      pipes.push({ pid: row.pid, role: 'pipe', command: row.command });
  }
  const manual: (StoppableOrphan | LeftoverEntry)[] = [
    ...orphans.filter((entry) => entry.cleanup === 'offered'),
    ...(unlistedHost === null ? partitionLeftovers(leftovers).manual : []),
  ];
  return {
    list: {
      host: hostEntry ? listed(hostEntry) : null,
      children: [
        ...hostProcesses.filter((entry) => entry !== hostEntry).map(listed),
        ...unreported,
      ],
      ui,
      pipes,
      otherHosts,
      orphans,
      killCommand:
        manual.length === 0 ? null : stopProcessCommand(manual.map((entry) => entry.pid)),
      scan: input.table === null ? 'unavailable' : 'complete',
    },
    leftovers:
      unlistedHost === null
        ? {
            leftovers,
            leftoversScan: input.readIssues?.length
              ? { undetermined: unreadRegistryCause(input.readIssues) }
              : 'complete',
          }
        : {
            leftovers: [],
            leftoversScan: {
              undetermined:
                stoppingHost === null
                  ? 'the running background process could not be verified'
                  : 'the background process is stopping',
            },
          },
    manual,
    stoppingHost,
  };
}

const MIN_ROLE_WIDTH = 16;

export function renderCloudProcesses({
  list,
  leftovers: { leftovers, leftoversScan },
  manual,
  stoppingHost,
}: ClassifiedCloudProcesses): string {
  const roleWidth = Math.max(
    MIN_ROLE_WIDTH,
    ...[
      ...(list.host ? ['gateway-host'] : []),
      ...[...list.children, ...list.ui, ...list.pipes, ...list.otherHosts].map(
        (entry) => entry.role,
      ),
      ...[...leftovers, ...list.orphans].map((entry) => entry.kind),
    ].map((role) => role.length + 1),
  );
  const line = (entry: { readonly pid: number }, role: string, detail: string): string =>
    `  ${String(entry.pid).padEnd(8)}${role.padEnd(roleWidth)}${detail}`;
  const out: string[] = [];
  out.push(
    list.host
      ? `Background process: pid ${list.host.pid}, started ${list.host.startedAt ?? 'unknown'}`
      : stoppingHost === null
        ? 'Background process: not running'
        : `Background process: pid ${stoppingHost}, stopping`,
  );
  const rows = [
    ...(list.host ? [line(list.host, 'gateway-host', list.host.command ?? '')] : []),
    ...list.children.map((entry) =>
      line(entry, entry.role, entry.brain ?? entry.command ?? entry.startedAt ?? ''),
    ),
    ...list.ui.map((entry) => line(entry, entry.role, entry.command ?? '')),
    ...list.pipes.map((entry) => line(entry, entry.role, entry.command ?? '')),
  ];
  if (rows.length > 0) out.push(`  ${'PID'.padEnd(8)}${'ROLE'.padEnd(roleWidth)}DETAIL`, ...rows);
  const { endable } = partitionLeftovers(leftovers);
  const afterGit = stopAgainText(leftovers);
  if (leftoversScan !== 'complete') out.push(undeterminedLeftoversText(leftoversScan.undetermined));
  if (leftovers.length > 0)
    out.push(
      `Leftovers (${leftovers.length}) from an earlier run, not owned by the running background process:`,
      ...leftovers.map((entry) => {
        const note = entry.reason ?? (entry.startTimeUnknown ? 'start time unverified' : null);
        return line(
          entry,
          entry.kind,
          [
            note,
            entry.hostPid === undefined ? null : `host ${entry.hostPid}`,
            leftoverPlace(entry),
            entry.command,
          ]
            .filter(Boolean)
            .join(' · '),
        );
      }),
      ...whatEnds(endable, leftovers.length),
      ...(afterGit === null ? [] : [afterGit]),
    );
  if (list.otherHosts.length > 0)
    out.push(
      `Other background processes (${list.otherHosts.length}), not reported by this home folder's background process and not shown to be abandoned, so not offered for cleanup:`,
      ...list.otherHosts.map((entry) => line(entry, entry.role, entry.command)),
    );
  if (list.scan === 'unavailable')
    out.push('Orphan scan: not available; only the host and its children are listed.');
  else if (list.orphans.length === 0) out.push('Orphans: none');
  else
    out.push(
      `Orphans (${list.orphans.length}), not owned by the running background process:`,
      ...list.orphans.map((orphan) =>
        line(
          orphan,
          orphan.kind,
          `${orphan.hostPid === null ? '' : `host ${orphan.hostPid} · `}${orphan.command}`,
        ),
      ),
      ...(list.orphans.some((orphan) => orphan.cleanup === 'information-only')
        ? [
            `A ${BRAIN_CHECK_PROCESS_KIND} is listed for information only and not offered for cleanup: one still running is waiting for a folder to answer, and ends on its own once it does.`,
          ]
        : []),
    );
  if (list.killCommand)
    out.push(
      `To stop ${manual.length < leftovers.length + list.orphans.length ? leftoverList(manual) : manual.length === 1 ? 'it' : 'them'}, check each one above, then run: ${list.killCommand}`,
    );
  if (list.killCommand || endable.length > 0 || afterGit !== null) out.push(AGENT_ASKS_USER);
  return out.join('\n');
}
