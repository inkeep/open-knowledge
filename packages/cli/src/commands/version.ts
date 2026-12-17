import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  readFederatedMcpPointer,
  selectedCloudServer,
} from '@inkeep/openknowledge-core/brain-discovery';
import { fetchCloudRelease } from '@inkeep/openknowledge-core/cloud-auth';
import {
  type CloudRelease,
  cloudMcpUrl,
  cloudOutdatedAdvice,
  cloudReleaseMismatch,
} from '@inkeep/openknowledge-core/cloud-constants';
import { cloudChecksAppVersion } from '@inkeep/openknowledge-core/constants/product';
import { Command } from 'commander';
import { EXIT, exitWith, isClientOutdatedRefusal } from '../brain/generator/exit-codes.ts';
import {
  brainCliProduct,
  brainCliUpdateAdvice,
  cliUpdateEligibility,
  DEVICE_ADVICE,
  REBUILD_ADVICE,
} from '../brain/running-product.ts';
import { signInAvailable, type terminalSignInAdvice } from '../brain/sign-in-advice.ts';
import { addOutputFormatOptions, type OutputFormat, outputFormat } from '../output-format.ts';
import { cliCloudStateDirectory, readCliCloudPointer } from './pointer.ts';
import type { SignInReport } from './sign-in.ts';

type Verdict =
  | 'compatible'
  | 'unchecked'
  | 'update-desktop'
  | 'tools-diverged'
  | 'development'
  | 'unknown';

const VERDICT_EXIT: Record<Verdict, number> = {
  compatible: EXIT.ok,
  unchecked: EXIT.ok,
  development: EXIT.ok,
  unknown: EXIT.ok,
  'tools-diverged': EXIT.ok,
  'update-desktop': EXIT.outdated,
};

const COMPATIBILITY_FILE = 'compatibility.json';

function helpWarnings(npmCommand?: string): Partial<Record<Verdict, string>> {
  const update =
    cliUpdateEligibility() === 'self-managed'
      ? REBUILD_ADVICE + '.'
      : npmCommand
        ? `Run \`${npmCommand} update\` for this installation's update instructions.`
        : `Run \`${brainCliProduct().cliCommandName} update\`.`;
  return {
    'update-desktop': `This app is too old for OpenKnowledge Cloud. ${update}`,
    'tools-diverged': `OpenKnowledge Cloud runs a newer major; this help may list tools Cloud has changed. ${update}`,
  };
}

async function recordCloudCompatibility(
  home: string,
  appVersion: string | undefined,
  verdict: Verdict,
  release: CloudRelease | null = null,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  try {
    const { atomicWriteFileSync } = await import('@inkeep/openknowledge-core/server');
    const directory = cliCloudStateDirectory(home);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(
      join(directory, COMPATIBILITY_FILE),
      JSON.stringify({
        origin: knownCloudOrigin(home, env),
        verdict,
        appVersion: appVersion ?? null,
        minAppVersion: release?.minAppVersion ?? null,
        appMajor: release?.appMajor ?? null,
        checkedAt: new Date().toISOString(),
      }),
    );
  } catch {}
}

export async function recordOutdatedRefusal(
  home: string,
  appVersion: string | undefined,
  result: { readonly structuredContent?: unknown },
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  if (isClientOutdatedRefusal(result.structuredContent))
    await recordCloudCompatibility(home, appVersion, 'update-desktop', null, env);
}

export function cloudCompatibilityHelpWarning(
  home: string,
  appVersion: string | undefined,
  npmCommand?: string,
  env?: NodeJS.ProcessEnv,
): string {
  try {
    const warnings = helpWarnings(npmCommand);
    const record = JSON.parse(
      readFileSync(join(cliCloudStateDirectory(home), COMPATIBILITY_FILE), 'utf8'),
    ) as { origin?: unknown; verdict?: unknown; appVersion?: unknown };
    const warning =
      typeof record.verdict === 'string' && Object.hasOwn(warnings, record.verdict)
        ? warnings[record.verdict as Verdict]
        : undefined;
    return warning !== undefined &&
      record.appVersion === (appVersion ?? null) &&
      record.origin === knownCloudOrigin(home, env)
      ? `${warning}\n`
      : '';
  } catch {
    return '';
  }
}

function knownCloudOrigin(home: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const selected = selectedCloudServer(env);
  if (selected !== undefined) return selected;
  const resource =
    readFederatedMcpPointer(home, selected)?.resource ?? readCliCloudPointer(home, env)?.resource;
  return resource === undefined ? null : new URL(resource).origin;
}

export function cloudVersionHelpFooter(
  home: string,
  appVersion: string | undefined,
  packageVersion: string,
  command: string = brainCliProduct().cliCommandName,
  env?: NodeJS.ProcessEnv,
): string {
  if (selectedCloudServer(env) === null) return '\n' + DEVICE_ADVICE;
  let origin: string | null = null;
  try {
    origin = knownCloudOrigin(home, env);
  } catch {}
  const where =
    origin === null
      ? '/v1/mcp-tools and /v1/docs on your OpenKnowledge Cloud address'
      : `${origin}/v1/mcp-tools and ${origin}/v1/docs`;
  return `\nThis help describes app ${appVersion ?? `development build (${packageVersion})`}. Cloud may be newer: run \`${command} status\` to check, and see ${where} for what Cloud serves now.`;
}

export interface CloudVersionDeps {
  readonly home: string;
  readonly version: string;
  readonly releaseVersion?: string;
  readonly signInAdvice?: ReturnType<typeof terminalSignInAdvice>;
  readonly env?: NodeJS.ProcessEnv;
  readonly out: (text: string) => void;
  readonly fetch?: typeof fetch;
}

function adviceFor(
  verdict: Verdict,
  origin: string,
  release: CloudRelease | null,
  appVersion: string | undefined,
  checkedByCloud: boolean,
): string {
  switch (verdict) {
    case 'compatible':
      return `This app (${appVersion}) meets the minimum app version OpenKnowledge Cloud accepts (${release?.minAppVersion}).`;
    case 'unchecked':
      if (!checkedByCloud)
        return `OpenKnowledge Cloud does not check this app's version (${appVersion}) yet, so it was not compared.`;
      return `OpenKnowledge Cloud sets no minimum app version, so this app's version could not be checked. If a Cloud command fails, run \`${brainCliProduct().cliCommandName} update\`.`;
    case 'development':
      return 'This is a development build, so OpenKnowledge Cloud does not check its version.';
    case 'unknown':
      return 'OpenKnowledge Cloud could not be reached, so compatibility is unknown.';
    case 'update-desktop':
      return `This app is older than OpenKnowledge Cloud supports (${release?.minAppVersion} or newer). ${cloudOutdatedAdvice(origin, brainCliUpdateAdvice())}`;
    case 'tools-diverged':
      return `This app still works for now, but OpenKnowledge Cloud now serves app version ${release?.appMajor}.x and some Cloud tools changed. OpenKnowledge Cloud may start refusing tool calls from older app versions at any time, so update now. Until you update, agents in this app also get the OpenKnowledge Cloud MCP. ${brainCliUpdateAdvice()}; agents outside this app can connect to the OpenKnowledge Cloud MCP at ${cloudMcpUrl(origin)}.`;
  }
}

export async function reportCloudVersion(
  deps: CloudVersionDeps,
  format: OutputFormat,
  signIn?: SignInReport,
): Promise<{ readonly exit: number; readonly advice: string }> {
  const releaseVersion = deps.releaseVersion;
  const origin = knownCloudOrigin(deps.home, deps.env);
  const release: CloudRelease | null =
    origin === null ? null : await fetchCloudRelease(origin, deps.fetch ?? fetch);
  const checkedByCloud = releaseVersion !== undefined && cloudChecksAppVersion(releaseVersion);
  const verdict: Verdict =
    release === null
      ? 'unknown'
      : releaseVersion === undefined
        ? 'development'
        : !checkedByCloud
          ? 'unchecked'
          : (cloudReleaseMismatch(release, releaseVersion) ??
            (release.minAppVersion === null ? 'unchecked' : 'compatible'));
  if (verdict !== 'unknown')
    await recordCloudCompatibility(deps.home, releaseVersion, verdict, release, deps.env);
  const advice =
    selectedCloudServer(deps.env) === null
      ? DEVICE_ADVICE
      : origin === null
        ? `Sign in to OpenKnowledge Cloud to compare versions. ${signInAvailable(deps.signInAdvice)}`
        : adviceFor(verdict, origin, release, releaseVersion, checkedByCloud);
  if (format === 'json') {
    deps.out(
      `${JSON.stringify(
        {
          ...(signIn === undefined ? {} : { signIn }),
          app: { version: releaseVersion ?? null, packageVersion: deps.version },
          cloud: {
            origin,
            ...(release ?? { buildSha: null, minAppVersion: null, appMajor: null }),
          },
          verdict,
          message: advice,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const app =
      releaseVersion === undefined
        ? `App: development build (${deps.version})`
        : `App: ${releaseVersion}`;
    const cloud =
      origin === null
        ? 'Cloud: not signed in'
        : release === null
          ? `Cloud: ${origin} (unreachable)`
          : `Cloud: ${origin}, build ${release.buildSha ?? 'unknown'}, ${release.minAppVersion === null ? 'no minimum app version' : `supports app ${release.minAppVersion} and newer`}`;
    deps.out(
      `${app}\n${selectedCloudServer(deps.env) === null ? '' : `${cloud}\n`}Verdict: ${verdict}\n${advice}\n`,
    );
  }
  return { exit: VERDICT_EXIT[verdict], advice };
}

export function cloudVersionCommand(deps: CloudVersionDeps): Command {
  return addOutputFormatOptions(
    new Command('version').description(
      "Show this app's version, the oldest app version OpenKnowledge Cloud supports, and whether they are compatible.",
    ),
  ).action(async (_options: unknown, command: Command) => {
    const { exit, advice } = await reportCloudVersion(deps, outputFormat(command.opts()));
    if (exit !== EXIT.ok) throw exitWith(exit, advice);
  });
}
