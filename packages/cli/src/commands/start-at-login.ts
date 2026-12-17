import type { StartAtLogin, StartAtLoginChoice } from '@inkeep/openknowledge-core/local-api';
import { Command } from 'commander';
import { EXIT, exitWith } from '../brain/generator/exit-codes.ts';
import { brainCliProduct } from '../brain/running-product.ts';
import {
  addOutputFormatOptions,
  type OutputFormatOptions,
  outputFormat,
} from '../output-format.ts';
import type { StartAtLoginAnswer } from './host-control.ts';

export const START_AT_LOGIN_COMMAND = 'start-at-login';

export function startAtLoginLabel(
  chosen: StartAtLogin['chosen'],
  platform: NodeJS.Platform = process.platform,
): string | null {
  switch (chosen) {
    case 'off':
      return 'Off';
    case 'background':
      return platform === 'darwin' ? 'Menu bar only' : 'System tray only';
    case 'app':
      return 'Open the app';
    default:
      return null;
  }
}

export function startAtLoginText(
  answer: StartAtLogin,
  platform: NodeJS.Platform = process.platform,
): string {
  const { cliCommandName, productName } = brainCliProduct();
  const command = `${cliCommandName} ${START_AT_LOGIN_COMMAND}`;
  const label = startAtLoginLabel(answer.chosen, platform);
  if (label === null && answer.system !== 'needs_approval') return 'Start at login: Unknown.';
  if (
    answer.chosen === 'off' &&
    (answer.system === 'registered' || answer.system === 'needs_approval')
  )
    return `Start at login: Off, but the system still lists ${productName} to start at login. Run \`${command} off\` to ask the system again.`;
  switch (answer.system) {
    case 'registered':
      return `Start at login: ${label}.`;
    case 'needs_approval':
      return `Start at login: ${label ?? 'Unknown'}, but macOS is waiting for your approval. Allow ${productName} in System Settings > General > Login Items & Extensions.`;
    case 'not_registered':
      if (answer.chosen === 'off') return 'Start at login: Off.';
      return `Start at login: ${label}, but the system does not list ${productName} to start at login, so nothing starts. Run \`${command} ${answer.chosen}\` to register it again.`;
    default:
      return `Start at login: ${label}. What the system has registered could not be read.`;
  }
}

export interface StartAtLoginDeps {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly control: () => Promise<
    (chosen: StartAtLoginChoice | undefined) => Promise<StartAtLoginAnswer>
  >;
  readonly platform?: NodeJS.Platform;
}

export function startAtLoginCommand(deps: StartAtLoginDeps): Command {
  const platform = deps.platform ?? process.platform;
  const fail = (json: boolean, code: string, message: string, exit: number): never => {
    if (json) deps.out(`${JSON.stringify({ error: { code, message } }, null, 2)}\n`);
    else deps.err(`${message}\n`);
    throw exitWith(exit, message);
  };
  const ask = async (
    json: boolean,
    chosen: StartAtLoginChoice | undefined,
  ): Promise<StartAtLoginAnswer> => {
    const control = await deps.control();
    try {
      return await control(chosen);
    } catch (error) {
      return fail(
        json,
        'host-failed',
        `The background process could not answer: ${error instanceof Error ? error.message : String(error)}`,
        EXIT.service,
      );
    }
  };
  const run = async (chosen: StartAtLoginChoice | undefined, options: OutputFormatOptions) => {
    const json = outputFormat(options) === 'json';
    const answer = await ask(json, chosen);
    if ('unavailable' in answer)
      return fail(json, `host-${answer.unavailable}`, answer.message, EXIT.service);
    if (answer.kind === 'not-offered')
      return fail(json, 'start-at-login-not-offered', answer.message, EXIT.refused);
    if (answer.kind === 'unconfirmed')
      return fail(json, 'write_outcome_unknown', answer.message, EXIT.service);
    if (answer.kind === 'refused')
      return fail(
        json,
        answer.reason,
        answer.reason === 'icon_off'
          ? `Start at login was not changed: ${startAtLoginLabel('background', platform)} starts only the icon, and the icon is off. Turn the icon on first, or choose \`app\`.`
          : answer.message,
        EXIT.refused,
      );
    const { chosen: kept, system } = answer;
    deps.out(
      json
        ? `${JSON.stringify({ chosen: kept, system }, null, 2)}\n`
        : `${startAtLoginText({ chosen: kept, system }, platform)}\n`,
    );
  };
  const value = (chosen: StartAtLoginChoice, description: string) =>
    addOutputFormatOptions(new Command(chosen).description(description)).action(
      (options: OutputFormatOptions) => run(chosen, options),
    );
  return new Command(START_AT_LOGIN_COMMAND)
    .description(
      `Choose what starts when you log in to this computer: nothing, ${platform === 'darwin' ? 'the menu bar icon' : 'the system tray icon'} with no window, or the app. The system is asked at once and its answer is shown; nothing is kept to be applied later.`,
    )
    .addCommand(value('off', 'Start nothing at login.'))
    .addCommand(
      value(
        'background',
        platform === 'darwin'
          ? 'Start the menu bar icon at login, with no window. Needs the icon setting on.'
          : "Start the system tray icon at login, with no window. Needs the icon setting on. On a desktop with no system tray, `background` opens the app's window at login.",
      ),
    )
    .addCommand(value('app', 'Open the app at login.'))
    .addCommand(
      addOutputFormatOptions(
        new Command('status').description(
          'Show what was chosen and what the system has registered.',
        ),
      ).action((options: OutputFormatOptions) => run(undefined, options)),
    );
}
