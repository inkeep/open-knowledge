import { CLI_NAME } from '@inkeep/openknowledge-core/brain-discovery';
import { CLOUD_SIGN_IN_FILE_RETRY_MS } from '@inkeep/openknowledge-core/cloud-token-client';
import { DESKTOP_PRODUCTS, OK_CHANNEL_ENV } from '@inkeep/openknowledge-core/constants/product';
import pkg from '../../package.json' with { type: 'json' };
import { NPM_PACKAGE } from '../npm-package.ts';
import { hostKindFor, runsFromNpxCache } from './cli-install-kind.ts';
import { brainCliProduct, brainCliProductName } from './running-product.ts';

export const appSignInAdvice = () =>
  `Sign in in the ${brainCliProduct().productName} app, then retry.`;

export function cliLoginAdvice(args = ''): string {
  const { command, selection } = terminalSignInAdvice();
  return [
    `To sign this CLI in without the app, a person can run \`${command} login${args}\`, an interactive browser sign-in; an agent should ask the user instead of running it.`,
    selection,
  ]
    .filter(Boolean)
    .join(' ');
}

export function terminalSignInAdvice(
  product = brainCliProductName(),
  installKind = hostKindFor(process.argv[1] ?? import.meta.filename),
  cliEntry = import.meta.filename,
  cliVersion = pkg.version,
) {
  const command =
    installKind === 'app'
      ? DESKTOP_PRODUCTS[product].cliCommandName
      : runsFromNpxCache(cliEntry)
        ? `npx -y ${NPM_PACKAGE}@${cliVersion}`
        : CLI_NAME;
  const selection =
    installKind === 'cli' && product !== 'stable'
      ? `In the terminal where you run the npm CLI, set ${OK_CHANNEL_ENV} to ${product} first.`
      : '';
  return { command, selection };
}

export function signInAvailable(advice = terminalSignInAdvice()): string {
  return [
    `The app, or \`${advice.command} login\` in a terminal, signs this computer in.`,
    advice.selection,
  ]
    .filter(Boolean)
    .join(' ');
}

export const notSignedIn = () =>
  `Not signed in to ${brainCliProduct().productName} on this computer. ${signInAvailable()}`;

export const appNotRunning = () =>
  `${brainCliProduct().productName} is not running, so the app's sign-in on this computer could not be used, and nothing ran.`;

export const signInOpened = () =>
  `Not signed in to ${brainCliProduct().productName} on this computer, so ${brainCliProduct().productName} was asked to open its sign-in, and nothing ran. Tell the user to finish signing in there, then retry the same command.`;

export const signInNotInChat = () =>
  `${brainCliProduct().productName} has not passed its sign-in to this chat yet, so nothing ran. If the user just finished signing in, retry the same command in about ${CLOUD_SIGN_IN_FILE_RETRY_MS / 1000} seconds. If it keeps failing, ask the user to sign in in the ${brainCliProduct().productName} app, or to start a new chat if they switched accounts.`;
