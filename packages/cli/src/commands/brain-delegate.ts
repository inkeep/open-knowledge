import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  currentDesktopProduct,
  type DesktopProductName,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';
import { EXIT } from '../brain/generator/exit-codes.ts';
import { uploadHandoff } from '../brain/interrupts.ts';
import { MAIN_ROOT_FLAGS, MAIN_ROOT_VALUE_OPTIONS, optionLength } from '../main-root-options.ts';
import { brainCliEntryPath, bundledBrainCli } from './bundled-brain-cli.ts';

const BRAIN_CLI_COMMANDS = [
  'folder-sync',
  'login',
  'logout',
  'open',
  'ps',
  'rotate-token',
  'start-at-login',
  'status',
  'stop',
  'update',
  'upload',
  'version',
];
const CLOUD_MAIN_CLI_COMMANDS: readonly string[] = ['mcp', 'host', 'migrate', 'uninstall'];
const LEADING_VALUE_OPTIONS = [...MAIN_ROOT_VALUE_OPTIONS, '--brain'];
const VERSION_REQUESTS = ['--version', '-V'];
const RELAYED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

export async function brainCliCommands(): Promise<ReadonlySet<string>> {
  const { brainToolCommands } = await import('../brain/generator/index.ts');
  return new Set([
    ...brainToolCommands().definitions.map((tool) => tool.name),
    ...BRAIN_CLI_COMMANDS,
  ]);
}

export async function cloudCliCommands(): Promise<ReadonlySet<string>> {
  return new Set([...(await brainCliCommands()), ...CLOUD_MAIN_CLI_COMMANDS]);
}

function bundledMainCli(brainCli: string | URL = import.meta.url): string | null {
  const path = fileURLToPath(new URL('../dist/cli.mjs', brainCli));
  return existsSync(path) ? path : null;
}

interface HandOff {
  spawn(command: string, args: readonly string[], options: SpawnOptions): ChildProcess;
  parent: Pick<NodeJS.Process, 'execPath' | 'platform'> & {
    stderr: Pick<NodeJS.WritableStream, 'write'>;
    on(signal: NodeJS.Signals, listener: NodeJS.SignalsListener): unknown;
    off(signal: NodeJS.Signals, listener: NodeJS.SignalsListener): unknown;
  };
}

function run(cli: string, argv: readonly string[], handOff: HandOff): Promise<number> {
  const { parent } = handOff;
  return new Promise((resolve) => {
    const upload = parent.platform !== 'win32' && argv[commandIndex(argv)] === 'upload';
    const child = handOff.spawn(parent.execPath, [cli, ...argv], {
      stdio: upload ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit',
      ...(upload && { env: { ...process.env, [uploadHandoff.marker]: '1' } }),
      windowsHide: true,
    });
    const relayed = parent.platform === 'win32' ? [] : RELAYED_SIGNALS;
    let uploadPhase: 'starting' | 'active' | 'released' = 'starting';
    let interruptedBeforeReady = false;
    const notify = (message: string) => {
      child.send(message, (error) => {
        if (error && message === uploadHandoff.interrupt) child.kill('SIGINT');
        else if (error && child.connected) {
          if (message !== uploadHandoff.release) {
            parent.stderr.write(`Could not reach the upload running in ${cli}: ${error.message}\n`);
          }
          child.disconnect();
        }
      });
    };
    if (upload) {
      child.on('message', (message) => {
        if (!child.connected) return;
        if (message === uploadHandoff.ready) {
          uploadPhase = 'active';
          notify(interruptedBeforeReady ? uploadHandoff.cancel : uploadHandoff.start);
        } else if (message === uploadHandoff.release) {
          uploadPhase = 'released';
          notify(uploadHandoff.release);
        }
      });
    }
    const relay = (signal: NodeJS.Signals) => {
      if (signal === 'SIGINT' && upload) {
        if (uploadPhase === 'active' && child.connected) {
          notify(uploadHandoff.interrupt);
          return;
        }
        if (uploadPhase === 'starting') interruptedBeforeReady = true;
      }
      child.kill(signal);
    };
    for (const signal of relayed) parent.on(signal, relay);
    const settle = (code: number) => {
      for (const signal of relayed) parent.off(signal, relay);
      resolve(code);
    };
    child.on('error', (error) => {
      parent.stderr.write(`Could not run ${cli}: ${error.message}\n`);
      settle(EXIT.service);
    });
    child.on('exit', (code, signal) =>
      settle(code ?? (signal ? 128 + constants.signals[signal] : 1)),
    );
  });
}

function leadingOptionLength(argv: readonly string[], index: number): number {
  return optionLength(argv, index, MAIN_ROOT_FLAGS, LEADING_VALUE_OPTIONS);
}

function afterLeadingOptions(argv: readonly string[], start: number): number {
  let index = start;
  for (
    let step = leadingOptionLength(argv, index);
    step > 0;
    step = leadingOptionLength(argv, index)
  )
    index += step;
  return index;
}

function commandIndex(argv: readonly string[]): number {
  const index = afterLeadingOptions(argv, 0);
  return index < argv.length ? index : -1;
}

export function helpTopic(argv: readonly string[], index = commandIndex(argv)): string | undefined {
  if (argv[index] !== 'help') return undefined;
  return argv[afterLeadingOptions(argv, index + 1)];
}

export function isRootHelpRequest(argv: readonly string[]): boolean {
  const index = commandIndex(argv);
  const token = argv[index];
  if (token === '--help' || token === '-h') return true;
  if (token !== 'help') return false;
  const topic = helpTopic(argv, index);
  return topic === undefined || topic.startsWith('-');
}

async function owner(
  argv: readonly string[],
  mainCommands?: readonly string[],
): Promise<'main' | 'project' | 'root-help' | null> {
  const index = commandIndex(argv);
  if (index === -1) return null;
  if (isRootHelpRequest(argv)) return 'root-help';
  const token = argv[index] as string;
  const brainCommands = await brainCliCommands();
  const command = token === 'help' ? (helpTopic(argv, index) as string) : token;
  if (brainCommands.has(command)) return 'project';
  if (VERSION_REQUESTS.includes(token)) return 'main';
  if (command.startsWith('-')) return null;
  return mainCommands === undefined || mainCommands.includes(command) ? 'main' : null;
}

export async function delegateToMainCli(
  argv: readonly string[],
  mainCli: string | null = bundledMainCli(),
  handOff: HandOff = { spawn, parent: process },
  product: DesktopProductName = resolveDesktopProductName(),
): Promise<number | null> {
  if (mainCli === null) return null;
  const target = await owner(argv, product === 'cloud' ? CLOUD_MAIN_CLI_COMMANDS : undefined);
  return target === 'main' ? run(mainCli, argv, handOff) : null;
}

export async function delegateToBrainCli(
  argv: readonly string[],
  brainCli: string | null = bundledBrainCli(),
  handOff: HandOff = { spawn, parent: process },
): Promise<number | null> {
  const target = await owner(argv);
  if (target !== 'project' && target !== 'root-help') return null;
  if (brainCli !== null) {
    return run(brainCli, argv, handOff);
  }
  if (target === 'root-help') return null;
  handOff.parent.stderr.write(
    `The project CLI entry ${brainCliEntryPath()} is unavailable. Reinstall ${currentDesktopProduct().productName} to restore it.\n`,
  );
  return EXIT.service;
}
