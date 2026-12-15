import type { ChildProcess } from 'node:child_process';
import type {
  DetachedLaunchLogWarning,
  DetachedLaunchReply,
  DetachedLaunchRequest,
} from '../main/background/client/detached-launch.ts';
import { spawnLoggedProcess } from '../main/background/client/logged-spawn.ts';

export interface DetachedLaunchPort {
  once(event: 'message', handler: (event: { data: DetachedLaunchRequest }) => void): unknown;
  postMessage(reply: DetachedLaunchReply): void;
}

export function serveDetachedLaunch(port: DetachedLaunchPort): void {
  port.once('message', ({ data: request }) => {
    let logWarning: DetachedLaunchLogWarning | undefined;
    const reply = (
      outcome: { readonly kind: 'started' } | { readonly kind: 'failed'; readonly error: string },
    ) => port.postMessage(logWarning === undefined ? outcome : { ...outcome, logWarning });
    let child: ChildProcess;
    try {
      child = spawnLoggedProcess(
        { file: request.file, args: request.args, env: request.env },
        request.logPath,
        (fields, message) => {
          logWarning = { message, fields: { ...fields, err: String(fields.err) } };
        },
      );
    } catch (error) {
      reply({ kind: 'failed', error: error instanceof Error ? error.message : String(error) });
      return;
    }
    child.once('spawn', () => reply({ kind: 'started' }));
    child.once('error', (error) => reply({ kind: 'failed', error: error.message }));
    child.unref();
  });
}
