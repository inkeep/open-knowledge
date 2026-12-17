import {
  type AppUpdateReport,
  requestAppUpdate,
  unsafeSignInSocketUpdateMessage,
} from '@inkeep/openknowledge-core/cloud-token-client';
import { ISOLATED_PROFILE } from '@inkeep/openknowledge-core/constants/product';
import { Command, Option } from 'commander';
import { BLOCKED_CONNECTION_MESSAGE } from '../brain/connection-errors.ts';
import { EXIT, exitWith } from '../brain/generator/exit-codes.ts';
import {
  brainCliDownloadUrl,
  brainCliProduct,
  brainCliProductName,
  cliUpdateEligibility,
  REBUILD_ADVICE,
} from '../brain/running-product.ts';
import { NPM_PACKAGE } from '../npm-package.ts';
import {
  addOutputFormatOptions,
  type OutputFormatOptions,
  outputFormat,
} from '../output-format.ts';
import { updateWithAppClosed } from './update-next-step.ts';

export interface CloudUpdateDeps {
  readonly home: string;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly request?: typeof requestAppUpdate;
  readonly installKind?: () => Promise<'app' | 'cli'>;
  readonly version: string;
}

const BETA_PRERELEASE = /-beta\.\d+$/;

function describe(report: AppUpdateReport): string {
  switch (report.action) {
    case 'up-to-date':
      return `${brainCliProduct().productName} ${report.current} is up to date.`;
    case 'available':
      return `${brainCliProduct().productName} ${report.available} is available (you have ${report.current}). Run \`${brainCliProduct().cliCommandName} update\` to install it.`;
    case 'ready':
      return `${brainCliProduct().productName} ${report.available} is downloaded (you have ${report.current}). Run \`${brainCliProduct().cliCommandName} update\` to relaunch and install it.`;
    case 'installing':
      return `Updating ${brainCliProduct().productName} from ${report.current} to ${report.available}. The app relaunches when the update is ready.`;
    case 'failed':
      return report.message ?? `${brainCliProduct().productName} could not check for updates.`;
  }
}

function updateOutsideCli(): string {
  const product = brainCliProductName();
  if (product === 'oss') return `${REBUILD_ADVICE}.`;
  return `Use Check for Updates in the app, or download the latest version from ${brainCliDownloadUrl(product)}.`;
}

export function cloudUpdateCommand(deps: CloudUpdateDeps): Command {
  const selfManaged = cliUpdateEligibility() === 'self-managed';
  const update = new Command('update')
    .description(
      selfManaged
        ? `${REBUILD_ADVICE}.`
        : `Ask the running ${brainCliProduct().productName} app to check for an update, download it and relaunch to install it.`,
    )
    .addOption(
      new Option(
        '--check',
        'Only report whether an update is available; do not install it.',
      ).hideHelp(selfManaged),
    )
    .action(async (_options: unknown, command: Command) => {
      const options = command.opts<OutputFormatOptions & { check?: boolean }>();
      const json = outputFormat(options) === 'json';
      const fail = (code: string, message: string) => {
        if (json) deps.out(`${JSON.stringify({ error: { code, message } }, null, 2)}\n`);
        else deps.err(`${message}\n`);
        throw exitWith(EXIT.service, message);
      };
      if (ISOLATED_PROFILE)
        return fail(
          'app-update-unsupported',
          'Internal builds do not update. Build a new copy from source.',
        );
      if (cliUpdateEligibility() === 'self-managed')
        return fail('app-update-unsupported', REBUILD_ADVICE + '.');
      const check = options.check === true;
      if ((await deps.installKind?.()) === 'cli') {
        const product = brainCliProductName();
        const reinstall = `You’re running the standalone CLI. Reinstall the CLI package to update it (\`npm install -g ${NPM_PACKAGE}@${BETA_PRERELEASE.test(deps.version) ? 'beta' : 'latest'}\`)`;
        return fail(
          'cli-package-managed',
          product === 'oss'
            ? `${reinstall}.`
            : `${reinstall}, or download the app from ${brainCliDownloadUrl(product)}.`,
        );
      }
      const send = () => (deps.request ?? requestAppUpdate)(deps.home, !check);
      const first = await send();
      const result = first.kind === 'ending' ? await send() : first;
      if (result.kind === 'ending')
        return fail(
          'host-stopping',
          `${brainCliProduct().productName} was ending, so it did not run the update. Run \`${brainCliProduct().cliCommandName} update\` again in a moment.`,
        );
      if (result.kind === 'no-app' || (result.kind === 'update' && result.report.appClosed))
        return fail('app-not-running', updateWithAppClosed(check));
      if (result.kind === 'bad-request')
        return fail(
          'app-update-unsupported',
          `This version of ${brainCliProduct().productName} cannot update from the CLI. ${updateOutsideCli()}`,
        );
      if (result.kind === 'blocked')
        return fail('local-connection-blocked', BLOCKED_CONNECTION_MESSAGE);
      if (result.kind === 'permission-denied')
        return fail('cloud-token-permission-denied', unsafeSignInSocketUpdateMessage());
      if (result.kind === 'timeout')
        return fail(
          'app-update-timeout',
          `${brainCliProduct().productName} did not answer the update request in time, and it may still be checking for or installing an update. Run \`${brainCliProduct().cliCommandName} update --check\` in a minute to see where it stands.`,
        );
      if (result.kind !== 'update')
        return fail(
          `app-update-${result.kind}`,
          `${brainCliProduct().productName} did not answer the update request (${result.kind}). ${updateOutsideCli()}`,
        );
      const { report } = result;
      if (report.action === 'failed') return fail('update-failed', describe(report));
      if (json)
        deps.out(
          `${JSON.stringify({ current: report.current, available: report.available, action: report.action, channel: report.channel }, null, 2)}\n`,
        );
      else deps.out(`${describe(report)}\n`);
    });
  return addOutputFormatOptions(update);
}
