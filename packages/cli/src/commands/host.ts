import { AGENT_ASKS_USER } from '@inkeep/openknowledge-core/brain-discovery';
import type { StartAtLoginChoice } from '@inkeep/openknowledge-core/local-api';
import type { HoldWait, HostProcessKind } from '@inkeep/openknowledge-core/server';
import { Command, CommanderError, Option } from 'commander';
import { backgroundProcessRestartAdvice, brainCliProduct } from '../brain/running-product.ts';
import {
  addOutputFormatOptions,
  type OutputFormatOptions,
  outputFormat,
} from '../output-format.ts';
import type { LeftoverEntry, LeftoversJson } from './host-ps.ts';
import type { CloudPsRunning } from './ps.ts';

const CLOUD_CLI_EXIT = 'openknowledge.open.failed';
const notRunning = () => `The ${brainCliProduct().productName} background process is not running.`;
const tooNew = () =>
  `A newer ${brainCliProduct().productName} background process is running and cannot be controlled from this build. Update ${brainCliProduct().productName}, then try again.`;

const unverifiedCode = (value: HostUnverified) =>
  value.older === true ? 'host-too-old' : 'host-unverified';

function unreadableText(detail: string): string {
  return `The background process answered in a form this CLI cannot read (${detail}). ${backgroundProcessRestartAdvice()}`;
}

export interface HostUnverified {
  readonly unverified: string;
  readonly pid: number;
  readonly cause: string;
  readonly startRead?: string;
  readonly older?: true;
}

export interface HostStopping {
  readonly stopping: string;
  readonly pid: number;
}

interface LeftoverPlace {
  readonly pid: number;
  readonly kind: string;
  readonly brain?: string;
  readonly brainRoot?: string | null;
}

export interface BrainStopped {
  readonly brain: string;
  readonly forced: boolean;
}

export interface BrainLeft {
  readonly brain: string | null;
  readonly pid: number | null;
  readonly reason: string;
  readonly endManually: boolean;
  readonly wait?: HoldWait;
}

export const stopAfterGit = () =>
  `Run \`${brainCliProduct().cliCommandName} stop all\` again after the git operation finishes.`;
export const stopAfterRetire = () =>
  `Run \`${brainCliProduct().cliCommandName} stop all\` again once it has finished shutting down.`;
export const stopAgainLater = () =>
  `Run \`${brainCliProduct().cliCommandName} stop all\` again later.`;

export function stopAgainText(
  entries: readonly {
    readonly kind?: HostProcessKind;
    readonly endManually?: boolean;
    readonly wait?: HoldWait;
  }[],
): string | null {
  const waiting = entries.filter(
    (entry) =>
      entry.endManually === false && (entry.kind === undefined || entry.kind === 'project-server'),
  );
  const sentences = [
    ...(waiting.some((entry) => entry.wait === 'git') ? [stopAfterGit()] : []),
    ...(waiting.some((entry) => entry.wait === 'retire') ? [stopAfterRetire()] : []),
    ...(waiting.some((entry) => entry.wait !== 'git' && entry.wait !== 'retire')
      ? [stopAgainLater()]
      : []),
  ];
  return sentences.length === 0 ? null : sentences.join(' ');
}

export function leftoverPlace(entry: LeftoverPlace): string {
  return entry.brainRoot ? `in ${entry.brainRoot}` : entry.brain ? `for brain ${entry.brain}` : '';
}

export function undeterminedLeftoversText(cause: string): string {
  return `Could not determine whether background processes from an earlier run are still running: ${cause.replace(/\.$/, '')}.`;
}

export function unreadRegistryCause(readIssues: readonly string[]): string {
  return readIssues.map((issue) => issue.replace(/\.$/, '')).join('; ');
}

export function leftoverName(entry: LeftoverPlace): string {
  const place = leftoverPlace(entry);
  return `${entry.kind} pid ${entry.pid}${place === '' ? '' : ` ${place}`}`;
}

export type BrainStop =
  | { readonly kind: 'stopped'; readonly forced: boolean }
  | { readonly kind: 'unknown'; readonly running: readonly string[] }
  | { readonly kind: 'refused'; readonly message: string; readonly wait?: 'git' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'failed'; readonly message: string };

export interface BrainsStopped {
  readonly readIssues?: readonly string[];
  readonly stopped: readonly BrainStopped[];
  readonly left: readonly BrainLeft[];
  readonly killCommand: string | null;
}

export interface HostControl {
  ps(): Promise<
    { readonly json: object; readonly leftovers: LeftoversJson; readonly text: string } | 'too-new'
  >;
  leftovers(): Promise<
    | {
        readonly found: readonly LeftoverEntry[];
        readonly text: string;
        readonly readIssues?: readonly string[];
      }
    | { readonly undetermined: string }
  >;
  stopBrain(name: string): Promise<BrainStop | 'too-new' | HostUnverified | HostStopping>;
  stopAll(): Promise<
    BrainsStopped | { readonly failed: string } | 'too-new' | HostUnverified | HostStopping
  >;
  inventory(): Promise<
    | CloudPsRunning
    | { readonly discoveryProblem: string }
    | { readonly unreadable: string }
    | 'not-running'
    | 'too-new'
    | HostUnverified
    | HostStopping
  >;
  rotateToken(): Promise<
    | { readonly token: string }
    | { readonly failed: string }
    | 'too-new'
    | HostUnverified
    | HostStopping
  >;
}

export interface CloudHostDeps {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly control: () => Promise<HostControl>;
  readonly startAtLoginAsked?: () => Promise<StartAtLoginChoice>;
}

export interface CloudBackgroundCommands {
  readonly ps: Command;
  readonly stop: Command;
  readonly rotateToken: Command;
}

const brainList = (brains: readonly string[]): string =>
  brains.map((brain) => `\`${brain}\``).join(', ');

function leftBrainText(left: BrainLeft): string {
  const name = left.brain === null ? `pid ${left.pid}` : `\`${left.brain}\``;
  return `${name} (${left.reason})`;
}

export function cloudBackgroundCommands(deps: CloudHostDeps): CloudBackgroundCommands {
  const refuse = (
    json: boolean,
    code: string,
    message: string,
    detail: Record<string, unknown> = {},
  ): never => {
    if (json) deps.out(`${JSON.stringify({ error: { code, message }, ...detail }, null, 2)}\n`);
    else deps.err(`${message}\n`);
    throw new CommanderError(69, CLOUD_CLI_EXIT, message);
  };
  const stopEvery = async (json: boolean) => {
    const control = await deps.control();
    const stopped = await control.stopAll();
    if (stopped === 'too-new') return refuse(json, 'host-too-new', tooNew());
    if ('unverified' in stopped) return refuse(json, unverifiedCode(stopped), stopped.unverified);
    if ('stopping' in stopped) return refuse(json, 'host-stopping', stopped.stopping);
    if ('failed' in stopped)
      return refuse(
        json,
        'brains-stop-incomplete',
        `Could not stop local brains: ${stopped.failed} ${AGENT_ASKS_USER}`,
      );
    const names = stopped.stopped.map((entry) => entry.brain);
    const forced = stopped.stopped.filter((entry) => entry.forced).map((entry) => entry.brain);
    const stoppedText =
      names.length === 0
        ? ''
        : `Stopped ${brainList(names)}.${forced.length === 0 ? '' : ` ${brainList(forced)} did not shut down on request, so ${forced.length === 1 ? 'it was' : 'they were'} ended.`} Each starts again the next time an agent uses it.`;
    if (stopped.left.length > 0 || stopped.readIssues?.length) {
      const again = stopAgainText(stopped.left);
      return refuse(
        json,
        'brains-stop-incomplete',
        [
          stoppedText,
          stopped.left.length
            ? `Not confirmed stopped: ${stopped.left.map(leftBrainText).join(', ')}.`
            : '',
          ...(stopped.readIssues ?? []),
          ...(stopped.killCommand === null
            ? []
            : [`Check each one, then run: \`${stopped.killCommand}\`.`]),
          ...(again === null ? [] : [again]),
          AGENT_ASKS_USER,
        ]
          .filter((part) => part !== '')
          .join(' '),
        {
          brains: stopped.stopped,
          left: stopped.left,
          killCommand: stopped.killCommand,
          readIssues: stopped.readIssues,
        },
      );
    }
    if (json) deps.out(`${JSON.stringify({ stopped: true, brains: stopped.stopped }, null, 2)}\n`);
    else
      deps.out(
        `${names.length === 0 ? 'No local brain is running here, so there is nothing to stop.' : stoppedText}\n`,
      );
  };
  const stopTarget = new Command('stop')
    .description(
      `Stop a local brain's server; it starts again the next time an agent uses it. \`stop all\` stops every local brain's server ${brainCliProduct().productName} runs on this computer, one an earlier run left behind included; a server started another way that ${brainCliProduct().productName} is not using keeps running.`,
    )
    .argument(
      '[target]',
      `a local brain name, or "all" for every local brain's server ${brainCliProduct().productName} runs`,
    )
    .action(async (target: string | undefined, options: OutputFormatOptions) => {
      const json = outputFormat(options) === 'json';
      if (target === 'all') return stopEvery(json);
      if (target === undefined)
        return refuse(
          json,
          'stop-target-required',
          `Name a local brain to stop, or run \`${brainCliProduct().cliCommandName} stop all\` to stop every local brain's server ${brainCliProduct().productName} runs. ${AGENT_ASKS_USER}`,
        );
      const control = await deps.control();
      const stopped = await control.stopBrain(target);
      if (stopped === 'too-new') return refuse(json, 'host-too-new', tooNew());
      if (typeof stopped === 'object' && 'unverified' in stopped)
        return refuse(json, unverifiedCode(stopped), stopped.unverified);
      if (typeof stopped === 'object' && 'stopping' in stopped)
        return refuse(json, 'host-stopping', stopped.stopping);
      if (stopped.kind === 'unknown')
        return refuse(
          json,
          'brain-not-running',
          stopped.running.length === 0
            ? `No local brain is running here, so \`${target}\` has nothing to stop.`
            : `No local brain named \`${target}\` is running here. Running: ${stopped.running.join(', ')}.`,
        );
      if (stopped.kind === 'refused')
        return refuse(
          json,
          'brain-stop-refused',
          `\`${target}\` is still running. ${stopped.message}`,
          stopped.wait === undefined ? {} : { wait: stopped.wait },
        );
      if (stopped.kind === 'timeout')
        return refuse(
          json,
          'brain-stop-timeout',
          `\`${target}\` did not stop in time and is still running.`,
        );
      if (stopped.kind === 'failed')
        return refuse(
          json,
          'brain-stop-failed',
          `Could not stop \`${target}\`: ${stopped.message}`,
        );
      if (json)
        deps.out(
          `${JSON.stringify({ stopped: true, brain: target, forced: stopped.forced }, null, 2)}\n`,
        );
      else
        deps.out(
          `Stopped \`${target}\`${stopped.forced ? ' (it did not shut down on request, so it was ended)' : ''}. It starts again the next time an agent uses it.\n`,
        );
    });
  const rotateToken = new Command('rotate-token')
    .description(
      'Replace the token agents use to connect by URL, and print the new one. Agents connected by URL need the new token.',
    )
    .action(async (options: OutputFormatOptions) => {
      const json = outputFormat(options) === 'json';
      const rotated = await (await deps.control()).rotateToken();
      if (rotated === 'too-new') return refuse(json, 'host-too-new', tooNew());
      if ('unverified' in rotated) return refuse(json, unverifiedCode(rotated), rotated.unverified);
      if ('stopping' in rotated) return refuse(json, 'host-stopping', rotated.stopping);
      if ('failed' in rotated) return refuse(json, 'token-rotate-failed', rotated.failed);
      if (json) deps.out(`${JSON.stringify({ rotated: true, token: rotated.token }, null, 2)}\n`);
      else
        deps.out(
          `The token for agents that connect by URL was replaced. Agents connected by URL need the new token: ${rotated.token}\n`,
        );
    });

  const ps = new Command('ps')
    .description(
      `Show what ${brainCliProduct().productName} runs on this computer: the background process and what keeps it running, synced folders, running local brains, the MCP server with its connection count, and the app's chats.`,
    )
    .usage('[options]')
    .argument('[modifier]')
    .option('--verbose', 'Also list identifiable processes and their command lines when available.')
    .addOption(new Option('--all').hideHelp())
    .action(
      async (
        modifier: string | undefined,
        options: OutputFormatOptions & { verbose?: boolean },
      ) => {
        const json = outputFormat(options) === 'json';
        if (modifier !== undefined && modifier !== 'all')
          return refuse(json, 'bad-argument', `Unknown argument \`${modifier}\` for ps.`);
        const control = await deps.control();
        const inventory = await control.inventory();
        if (typeof inventory === 'object' && 'discoveryProblem' in inventory)
          return refuse(json, 'discovery-unreadable', inventory.discoveryProblem);
        if (inventory === 'too-new') return refuse(json, 'host-too-new', tooNew());
        if (typeof inventory === 'object' && 'unverified' in inventory) {
          const listed = await control.ps();
          const shown = listed === 'too-new' ? null : listed;
          deps.out(
            json
              ? `${JSON.stringify(shown ? { ...shown.json, ...shown.leftovers } : { unverified: inventory.unverified }, null, 2)}\n`
              : `${shown?.text ?? inventory.unverified}\n`,
          );
          throw new CommanderError(69, CLOUD_CLI_EXIT, inventory.unverified);
        }
        if (typeof inventory === 'object' && 'unreadable' in inventory) {
          const notice = unreadableText(inventory.unreadable);
          const shown = await control
            .ps()
            .then((listed) => (listed === 'too-new' ? null : listed))
            .catch(() => null);
          if (json)
            deps.out(
              `${JSON.stringify({ running: true, notice, ...(shown ? { ...shown.leftovers, processes: shown.json } : {}) }, null, 2)}\n`,
            );
          else deps.out(`${notice}${shown ? `\n\n${shown.text}` : ''}\n`);
          return;
        }
        const listed = options.verbose ? await control.ps() : null;
        const processes = listed === null || listed === 'too-new' ? null : listed;
        const leftovers = processes
          ? null
          : await control.leftovers().catch((error: unknown) => ({
              undetermined: error instanceof Error ? error.message : String(error),
            }));
        const scanned: LeftoversJson | null =
          leftovers === null
            ? null
            : 'undetermined' in leftovers
              ? { leftovers: [], leftoversScan: { undetermined: leftovers.undetermined } }
              : {
                  leftovers: leftovers.found,
                  leftoversScan: leftovers.readIssues?.length
                    ? { undetermined: unreadRegistryCause(leftovers.readIssues) }
                    : 'complete',
                };
        const leftoverText =
          scanned === null
            ? ''
            : `${scanned.leftoversScan === 'complete' ? '' : `\n\n${undeterminedLeftoversText(scanned.leftoversScan.undetermined)}`}${leftovers !== null && 'found' in leftovers ? leftovers.text : ''}`;
        const leftoverJson: LeftoversJson | Record<string, never> =
          scanned ?? processes?.leftovers ?? {};
        const { cloudPsJson, renderCloudPs, startAtLoginPsLine } = await import('./ps.ts');
        if (inventory === 'not-running' || 'stopping' in inventory) {
          const message = inventory === 'not-running' ? notRunning() : inventory.stopping;
          const asked = deps.startAtLoginAsked && {
            chosen: await deps.startAtLoginAsked(),
            system: null,
          };
          const askedText = asked
            ? `\n${startAtLoginPsLine(asked, process.platform).join('   ')}`
            : '';
          if (json)
            deps.out(
              `${JSON.stringify(
                {
                  running: false,
                  ...(typeof inventory === 'object' && 'stopping' in inventory
                    ? { stopping: { pid: inventory.pid } }
                    : {}),
                  ...(asked ? { startAtLogin: asked } : {}),
                  ...leftoverJson,
                  ...(processes ? { processes: processes.json } : {}),
                },
                null,
                2,
              )}\n`,
            );
          else
            deps.out(
              `${message}${askedText}${leftoverText}${processes ? `\n\n${processes.text}` : ''}\n`,
            );
          return;
        }
        if (json)
          deps.out(
            `${JSON.stringify(
              {
                ...cloudPsJson(inventory),
                ...leftoverJson,
                ...(processes ? { processes: processes.json } : {}),
              },
              null,
              2,
            )}\n`,
          );
        else
          deps.out(
            `${renderCloudPs(inventory, brainCliProduct().cliCommandName, Date.now())}${leftoverText}${processes ? `\n\nProcesses\n${processes.text}` : ''}\n`,
          );
      },
    );
  for (const command of [ps, stopTarget, rotateToken]) addOutputFormatOptions(command);
  return { ps, stop: stopTarget, rotateToken };
}
