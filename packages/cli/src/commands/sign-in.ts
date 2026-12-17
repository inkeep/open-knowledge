import { homedir } from 'node:os';
import { AGENT_ASKS_USER } from '@inkeep/openknowledge-core/brain-discovery';
import { CloudKeyringUnavailableError } from '@inkeep/openknowledge-core/cloud-auth';
import { DESKTOP_PRODUCTS, ISOLATED_PROFILE } from '@inkeep/openknowledge-core/constants/product';
import { Command } from 'commander';
import { DEFAULT_CLOUD_SERVER_URL } from '../../../core/src/cloud-default.ts';
import type { GatewayClient } from '../background-host/host/gateway-client.ts';
import { EXIT } from '../brain/generator/exit-codes.ts';
import { brainCliProduct } from '../brain/running-product.ts';
import {
  appNotRunning,
  signInAvailable,
  type terminalSignInAdvice,
} from '../brain/sign-in-advice.ts';
import {
  addOutputFormatOptions,
  type OutputFormat,
  type OutputFormatOptions,
  outputFormat,
} from '../output-format.ts';
import type { CliSignInStatus } from './cli-auth.ts';
import {
  cloudCommandAction,
  cloudCommandError,
  isCredentialStoreFailure,
  printableCause,
} from './command-error.ts';

export interface CloudSignInIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const CLOUD = DESKTOP_PRODUCTS.cloud.productName;

const NOT_SIGNED_IN = 'Not signed in.';
const startedToAnswer = () =>
  `Started ${brainCliProduct().productName} in the background to read the app's sign-in.`;
const APP_SIGN_IN_UNREAD = "The app on this computer has a saved sign-in, which couldn't be read.";
const APP_SIGN_IN_KEPT =
  'The app on this computer has a saved sign-in, so this terminal was not signed in.';

function logoutUnfinished(cause: unknown): string {
  return `CLI sign-out is not finished, because the system credential store could not be read. Start or unlock the credential store. ${AGENT_ASKS_USER} Then run \`${brainCliProduct().cliCommandName} logout\` again. Cause: ${printableCause(cause)}`;
}

export type SignInReport =
  | {
      readonly status: 'signed-in';
      readonly where: 'app' | 'terminal';
      readonly email: string | null;
    }
  | { readonly status: 'unreadable'; readonly where: 'app' | 'terminal' }
  | { readonly status: 'signed-out' };

function signedInLine(email: string | null, where: 'the app' | 'this terminal'): string {
  return email === null
    ? `Signed in to ${CLOUD} in ${where}.`
    : `Signed in as ${email} in ${where}.`;
}

function signInText(report: SignInReport): string {
  if (report.status === 'signed-in')
    return signedInLine(report.email, report.where === 'app' ? 'the app' : 'this terminal');
  return report.status === 'unreadable' && report.where === 'app'
    ? APP_SIGN_IN_UNREAD
    : NOT_SIGNED_IN;
}

function appSignedInRefusal(email: string | null): string {
  return email === null
    ? 'The app on this computer is signed in. Terminal commands use that account.'
    : `The app on this computer is signed in as ${email}. Terminal commands use that account.`;
}

type AppAccount =
  | { readonly kind: 'none' }
  | { readonly kind: 'account'; readonly email: string | null; readonly started: boolean }
  | { readonly kind: 'signed-out'; readonly started: boolean }
  | { readonly kind: 'unread'; readonly reason: string; readonly started: boolean };

async function appAccount(
  home: string,
  start: GatewayClient['start'] | undefined,
  env: NodeJS.ProcessEnv,
): Promise<AppAccount> {
  const [
    { readFederatedMcpPointer, selectedCloudServer },
    { requestAppAccount },
    { appStatusRemedy },
  ] = await Promise.all([
    import('@inkeep/openknowledge-core/brain-discovery'),
    import('@inkeep/openknowledge-core/cloud-token-client'),
    import('../brain/cloud.ts'),
  ]);
  const pointer = readFederatedMcpPointer(home, selectedCloudServer(env));
  if (pointer === undefined) return { kind: 'none' };
  let answer = await requestAppAccount(home, pointer.resource);
  let acquiredApp = false;
  let started = false;
  if (answer.kind === 'no-app' && start !== undefined) {
    const acquired = await start();
    if (acquired.kind === 'failed') return { kind: 'unread', reason: acquired.cause, started };
    acquiredApp = acquired.gateway.host === 'app';
    started = acquiredApp && acquired.launchRequested;
    answer = await requestAppAccount(home, pointer.resource);
  }
  if (answer.kind === 'account') return { kind: 'account', email: answer.email, started };
  if (answer.kind === 'signed-out') return { kind: 'signed-out', started };
  if (answer.kind === 'no-app') {
    return {
      kind: 'unread',
      reason: acquiredApp
        ? appNotRunning()
        : `Open ${brainCliProduct().productName}, then try this command again.`,
      started,
    };
  }
  return { kind: 'unread', reason: appStatusRemedy(answer.kind), started };
}

export function cloudSignInCommands(
  io: CloudSignInIo,
  home: string | undefined,
  compatibility: (format: OutputFormat, signIn: SignInReport) => Promise<number>,
  start?: GatewayClient['start'],
  advice?: ReturnType<typeof terminalSignInAdvice>,
  env: NodeJS.ProcessEnv = process.env,
): Command[] {
  const auth = async () => (await import('./cli-auth.ts')).createCliCloudAuth(home, { env });
  const login = new Command('login')
    .description('Sign this CLI in to OpenKnowledge Cloud while the app is not signed in')
    .option(
      '--server <url>',
      'Cloud server URL (default: OK_CLOUD_ORIGIN, saved server, or OpenKnowledge Cloud)',
    )
    .action(({ server }: { server?: string }) =>
      cloudCommandAction(io, async () => {
        const app = await appAccount(home ?? homedir(), start, env);
        if (app.kind === 'account') {
          io.err(`error: ${appSignedInRefusal(app.email)}\n`);
          return EXIT.refused;
        }
        if (app.kind === 'unread') {
          io.err(`error: ${APP_SIGN_IN_KEPT} ${app.reason}\n`);
          return EXIT.service;
        }
        const { readCliCloudPointer } = await import('./cli-auth.ts');
        const controller = new AbortController();
        const cancel = () => controller.abort();
        process.once('SIGINT', cancel);
        try {
          if (
            ISOLATED_PROFILE &&
            server !== undefined &&
            (!/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(server) ||
              URL.parse(server)?.origin !== ISOLATED_PROFILE.cloudOrigin)
          )
            throw new Error('This app is built for a different server.');
          const previous = readCliCloudPointer(home, env);
          const selected =
            ISOLATED_PROFILE?.cloudOrigin ??
            server ??
            (env.OK_CLOUD_ORIGIN?.trim() || undefined) ??
            (previous ? new URL(previous.resource).origin : undefined) ??
            DEFAULT_CLOUD_SERVER_URL;
          if (!(await (await auth()).login(selected, controller.signal)))
            throw new Error('The CLI could not sign in to this server.');
          io.out('CLI signed in.\n');
          return EXIT.ok;
        } finally {
          process.off('SIGINT', cancel);
        }
      }),
    );
  const logout = new Command('logout').description('End this CLI sign-in').action(() =>
    cloudCommandAction(io, async () => {
      const outcome = await (await auth()).logout().catch((error: unknown) => {
        if (!isCredentialStoreFailure(error)) throw error;
        return { unfinished: logoutUnfinished(error) };
      });
      if (typeof outcome !== 'string') {
        io.err(`error: ${outcome.unfinished}\n`);
        return EXIT.service;
      }
      io.out(
        {
          revoked: 'CLI signed out.\n',
          terminal: 'CLI signed out locally. Server revocation could not be confirmed.\n',
          pending:
            'CLI access removed locally. Server revocation is pending; the next logout or status retries it, and logout exits 0 once none is pending.\n',
        }[outcome],
      );
      return outcome === 'pending' ? EXIT.retry : EXIT.ok;
    }),
  );
  const status = new Command('status')
    .description('Show sign-in and app compatibility with OpenKnowledge Cloud')
    .action((options: OutputFormatOptions) =>
      cloudCommandAction(io, async () => {
        const { CliAuthBusyError } = await import('./cli-auth.ts');
        const cli = await (await auth()).status().then(
          (
            signIn,
          ):
            | CliSignInStatus
            | { readonly unreadable: string }
            | { readonly busy: InstanceType<typeof CliAuthBusyError> } => signIn,
          (error: unknown) => {
            if (error instanceof CliAuthBusyError) return { busy: error };
            if (!(error instanceof CloudKeyringUnavailableError)) throw error;
            return { unreadable: cloudCommandError(error).message };
          },
        );
        const app = await appAccount(home ?? homedir(), start, env);
        if (app.kind !== 'none' && app.started) io.err(`${startedToAnswer()}\n`);
        let signIn: SignInReport;
        if (app.kind === 'account')
          signIn = { status: 'signed-in', where: 'app', email: app.email };
        else if (app.kind === 'unread') {
          io.err(`${app.reason}\n`);
          signIn = { status: 'unreadable', where: 'app' };
        } else if ('busy' in cli) throw cli.busy;
        else if ('unreadable' in cli) {
          io.err(`${cli.unreadable}\n`);
          signIn = { status: 'unreadable', where: 'terminal' };
        } else if (app.kind === 'signed-out' || cli.status === 'signed-out') {
          io.err(`${signInAvailable(advice)}\n`);
          signIn = { status: 'signed-out' };
        } else signIn = { status: 'signed-in', where: 'terminal', email: cli.email };
        const format = outputFormat(options);
        if (format === 'text') io.out(`${signInText(signIn)}\n`);
        return compatibility(format, signIn);
      }),
    );
  return [login, logout, addOutputFormatOptions(status)];
}
