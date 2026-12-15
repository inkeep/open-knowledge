import type { HostLog } from './logged-spawn.ts';

export interface DetachedLaunchRequest {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly logPath: string;
}

export interface DetachedLaunchLogWarning {
  readonly fields: Record<string, unknown>;
  readonly message: string;
}

export type DetachedLaunchReply =
  | { readonly kind: 'started'; readonly logWarning?: DetachedLaunchLogWarning }
  | {
      readonly kind: 'failed';
      readonly error: string;
      readonly logWarning?: DetachedLaunchLogWarning;
    };

export interface DetachedLauncher {
  once(event: 'message', listener: (reply: DetachedLaunchReply) => void): unknown;
  once(event: 'exit', listener: (code: number) => void): unknown;
  postMessage(request: DetachedLaunchRequest): void;
  kill(): boolean;
}

export function launchThroughUtility(
  fork: () => DetachedLauncher,
  request: DetachedLaunchRequest,
  report: { readonly warn: HostLog; readonly failed: (fields: Record<string, unknown>) => void },
): void {
  const launcher = fork();
  let replied = false;
  launcher.once('message', (reply) => {
    replied = true;
    if (reply.logWarning !== undefined) {
      report.warn(reply.logWarning.fields, reply.logWarning.message);
    }
    if (reply.kind === 'failed') report.failed({ err: reply.error });
    launcher.kill();
  });
  launcher.once('exit', (code) => {
    if (!replied) report.failed({ launcherExitCode: code });
  });
  launcher.postMessage(request);
}
