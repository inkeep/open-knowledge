import { chmodSync, lstatSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import type { CallAdmission, CallOutcome } from './background-host/control/holds.ts';
import { cloudTokenSocketPath } from './cloud-state-paths.ts';
import { CloudTokenEndpointError, prepareTokenEndpoint } from './cloud-token-endpoint.ts';
import {
  AGENT_UPLOAD_FOLDERS_TOO_LONG,
  type AgentUploadFolders,
  type AppAccountAnswer,
  type AppCloudToken,
  type AppTokenResult,
  type AppUpdateReport,
  agentUploadFoldersFit,
  agentUploadFoldersReply,
  CLOUD_TOKEN_ENDING_ERROR,
  CLOUD_TOKEN_MAX_FRAME_BYTES,
  CLOUD_TOKEN_SERVER_TIMEOUT_MS,
  isAppTokenError,
  projectAgentUploadFolders,
  projectAppAccount,
  projectAppToken,
  projectAppUpdate,
  readTokenFrame,
  recordOf,
  timeoutBudget,
} from './cloud-token-protocol.ts';

const CLOSE_GRACE_MS = 5000;

export { cloudTokenSocketPath } from './cloud-state-paths.ts';
export {
  rejectCloudToken,
  requestCloudToken,
  requestCloudTokenResult,
} from './cloud-token-client.ts';
export type {
  AppAccountAnswer,
  AppCloudToken,
  AppTokenResult,
  AppUpdateReport,
  CloudTokenResult,
} from './cloud-token-protocol.ts';

export async function serveCloudTokens(
  home: string,
  answer: (resource: string) => Promise<AppTokenResult | AppCloudToken | null>,
  options: {
    readonly timeoutMs?: number;
    readonly update?: (install: boolean) => Promise<AppUpdateReport>;
    readonly reject?: (resource: string, token: string) => void;
    readonly agentUploadFolders?: (resource: string) => Promise<AgentUploadFolders>;
    readonly account?: (resource: string) => Promise<AppAccountAnswer>;
    readonly admitCall?: () => CallAdmission | 'ending';
  } = {},
): Promise<Server> {
  const timeoutMs = timeoutBudget(options.timeoutMs ?? CLOUD_TOKEN_SERVER_TIMEOUT_MS);
  const closeGraceMs = Math.min(timeoutMs, CLOSE_GRACE_MS);
  const path = cloudTokenSocketPath(home);
  const posix = process.platform !== 'win32';
  await prepareTokenEndpoint(home, path);
  const server = createServer((socket) => {
    let settled = false;
    let held: CallAdmission | undefined;
    const letGo = (outcome: CallOutcome) => {
      const release = held;
      held = undefined;
      release?.(outcome);
    };
    const admitted = (): boolean => {
      const admission = options.admitCall?.();
      if (admission === 'ending') {
        reply({ error: CLOUD_TOKEN_ENDING_ERROR });
        return false;
      }
      held = admission;
      return true;
    };
    const timer = setTimeout(() => reply({ error: 'timeout' }), timeoutMs);
    let cleanupFrame = () => {};
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      cleanupFrame();
    };
    const reply = (value: unknown) => {
      if (settled || socket.destroyed) return;
      cleanup();
      const frame = `${JSON.stringify(value)}\n`;
      socket.end(
        Buffer.byteLength(frame) <= CLOUD_TOKEN_MAX_FRAME_BYTES
          ? frame
          : `${JSON.stringify({ error: 'unavailable' })}\n`,
        (error?: Error | null) => letGo(error ? 'lost' : 'answered'),
      );
      setTimeout(() => socket.destroy(), closeGraceMs).unref();
    };
    socket.on('error', cleanup);
    socket.once('close', () => {
      cleanup();
      letGo('lost');
    });
    cleanupFrame = readTokenFrame(socket, (frame) => {
      let parsed: unknown;
      try {
        parsed = frame.kind === 'frame' ? JSON.parse(frame.text) : undefined;
      } catch {
        return reply({ error: 'bad-request' });
      }
      const update = options.update;
      if (update && recordOf(parsed) && recordOf(parsed.update)) {
        const install = parsed.update.install === true;
        if (!admitted()) return;
        Promise.resolve()
          .then(() => update(install))
          .then(
            (report) => {
              const projected = projectAppUpdate(report);
              reply(projected ? { update: projected } : { error: 'unavailable' });
            },
            () => reply({ error: 'unavailable' }),
          );
        return;
      }
      const agentUploadFolders = options.agentUploadFolders;
      if (agentUploadFolders && recordOf(parsed) && recordOf(parsed.agentUploadFolders)) {
        const { resource } = parsed.agentUploadFolders;
        if (typeof resource !== 'string' || !resource) return reply({ error: 'bad-request' });
        if (!admitted()) return;
        Promise.resolve()
          .then(() => agentUploadFolders(resource))
          .then(
            (folders) => {
              const projected = projectAgentUploadFolders(folders);
              if (!projected) return reply({ error: 'unavailable' });
              reply(
                agentUploadFoldersFit(projected)
                  ? agentUploadFoldersReply(projected)
                  : AGENT_UPLOAD_FOLDERS_TOO_LONG,
              );
            },
            () => reply({ error: 'unavailable' }),
          );
        return;
      }
      const account = options.account;
      if (account && recordOf(parsed) && recordOf(parsed.account)) {
        const { resource } = parsed.account;
        if (typeof resource !== 'string' || !resource) return reply({ error: 'bad-request' });
        if (!admitted()) return;
        Promise.resolve()
          .then(() => account(resource))
          .then(
            (answer) => {
              if (answer.kind !== 'account') return reply({ error: answer.kind });
              const projected = projectAppAccount(answer);
              reply(projected ? { account: projected } : { error: 'unavailable' });
            },
            () => reply({ error: 'unavailable' }),
          );
        return;
      }
      if (!recordOf(parsed) || typeof parsed.resource !== 'string' || !parsed.resource)
        return reply({ error: 'bad-request' });
      const resource = parsed.resource;
      if (parsed.action === 'reject') {
        if (typeof parsed.token !== 'string' || !options.reject)
          return reply({ error: 'bad-request' });
        if (!admitted()) return;
        try {
          options.reject(resource, parsed.token);
        } catch {
          return reply({ error: 'unavailable' });
        }
        return reply({ ok: true });
      }
      if (parsed.action !== undefined) return reply({ error: 'bad-request' });
      if (!admitted()) return;
      Promise.resolve()
        .then(() => answer(resource))
        .then(
          (result) => {
            if (result === null) return reply({ error: 'signed-out' });
            if (recordOf(result) && isAppTokenError(result.kind))
              return reply({ error: result.kind });
            const token = projectAppToken(
              recordOf(result) && result.kind === 'token' ? result.token : result,
            );
            reply(token ?? { error: 'unavailable' });
          },
          () => reply({ error: 'unavailable' }),
        );
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      try {
        if (posix) {
          const stat = lstatSync(path);
          if (!stat.isSocket() || stat.uid !== process.geteuid?.())
            throw new CloudTokenEndpointError('EACCES');
          chmodSync(path, 0o600);
        }
        server.off('error', reject);
        resolve(server);
      } catch (error) {
        server.close(() => reject(error));
      }
    });
  });
}
