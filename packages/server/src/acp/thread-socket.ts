import type {
  ThreadErrorCode,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  parseThreadClientFrame,
  THREAD_DOCUMENT_PATH,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { PinoLogger } from '../logger.ts';
import { type AcpThreadManager, ThreadOpError, ThreadRefusalError } from './thread-manager.ts';

interface ThreadSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: unknown) => void): void;
  on(event: 'close', listener: () => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
}

export function attachAcpThreadSocket(
  ws: ThreadSocket,
  manager: AcpThreadManager,
  log: PinoLogger,
  maxFrameBytes = 1024 * 1024,
  onOverflow?: () => void,
): void {
  const subscriptions = new Map<string, (frame: ThreadServerFrame) => void>();
  let socket: 'open' | 'closed' = 'open';
  let sentIntent = false;
  const pendingCreates = new Set<Set<string>>();
  const markDismissed = (threadId: string): void => {
    for (const dismissed of pendingCreates) dismissed.add(threadId);
  };

  const send = (frame: ThreadServerFrame): void => {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      log.warn({ kind: 'send-failed' }, '[acp-thread-socket] send failed');
    }
  };

  const sendError = (
    code: Parameters<typeof errorFrame>[0],
    message: string,
    extra?: ErrorFrameContext,
  ): void => send(errorFrame(code, message, extra));

  const sendRoster = (): void =>
    send({
      op: 'threads',
      threads: manager.listThreads(),
      attachmentCapabilities: {
        pathOnly: true,
        maxFrameBytes,
        sendAcknowledgements: true,
        projectFiles: true,
        submissionScope: manager.submissionScope,
        repeatRefusedAfterDelete: true,
        earlyStart: true,
      },
    });

  const answerConfigure = (frame: { threadId: string; reqId?: string }, applied: boolean): void => {
    const { reqId, threadId } = frame;
    if (reqId !== undefined && socket === 'open')
      send({ op: 'configured', reqId, threadId, applied });
  };

  ws.on('message', (data) => {
    const raw =
      typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : '';
    const frame = parseThreadClientFrame(raw);
    if (frame === null) {
      let reqId: string | undefined;
      try {
        const rawFrame: unknown = JSON.parse(raw);
        if (
          typeof rawFrame === 'object' &&
          rawFrame !== null &&
          'reqId' in rawFrame &&
          typeof rawFrame.reqId === 'string' &&
          rawFrame.reqId.length <= 256
        )
          reqId = rawFrame.reqId;
      } catch {}
      sendError('bad-frame', 'unrecognized frame', { reqId });
      return;
    }
    void (async () => {
      try {
        switch (frame.op) {
          case 'list': {
            sendRoster();
            return;
          }
          case 'intent': {
            sentIntent = true;
            manager.startOnIntent(
              {
                agent: frame.agent,
                attachmentDraftId: frame.attachmentDraftId,
                newChatSettings: frame.newChatSettings,
              },
              ws,
            );
            return;
          }
          case 'intent_withdraw': {
            manager.withdrawIntent(ws, 'withdrawn');
            return;
          }
          case 'create': {
            const dismissed = new Set<string>();
            pendingCreates.add(dismissed);
            const creating = manager.createThread(
              {
                agent: frame.agent,
                submissionId: frame.submissionId,
                clickLead: frame.clickLead,
                attachmentDraftId: frame.attachmentDraftId,
                prompt: frame.prompt,
                attachments: frame.attachments,
                documentPath: frame[THREAD_DOCUMENT_PATH],
                commentThreadId: frame.commentThreadId,
                titleHint: frame.titleHint,
                newChatSettings: frame.newChatSettings,
              },
              ws,
            );
            const info = await creating.finally(() => pendingCreates.delete(dismissed));
            const earlyStart = manager.earlyStartOf(info);
            send({
              op: 'created',
              reqId: frame.reqId,
              info,
              ...(earlyStart === undefined ? {} : { earlyStart }),
            });
            if (dismissed.has(info.threadId)) return;
            await subscribeTo(frame.op, info.threadId, 0);
            return;
          }
          case 'subscribe': {
            await subscribeTo(frame.op, frame.threadId, frame.sinceSeq ?? 0, true);
            return;
          }
          case 'resume': {
            const info = await manager.resumeThread(
              frame.threadId,
              frame.prompt,
              frame.attachments,
              frame.clickLead,
            );
            send({ op: 'resumed', reqId: frame.reqId, info });
            await subscribeTo(frame.op, frame.threadId, 0);
            return;
          }
          case 'retry': {
            const info = await manager.retryThread(frame.threadId);
            send({ op: 'retried', reqId: frame.reqId, info });
            return;
          }
          case 'terminal_auth_launch': {
            const launch = manager.terminalAuthLaunch(frame.threadId, frame.methodId);
            send({ op: 'terminal_auth_launch_ready', reqId: frame.reqId, launch });
            return;
          }
          case 'authenticate': {
            const info = await manager.authenticateThread(frame.threadId, frame.methodId);
            send({ op: 'authenticated', reqId: frame.reqId, info });
            return;
          }
          case 'delete': {
            await manager.deleteThread(frame.threadId);
            const sink = subscriptions.get(frame.threadId);
            if (sink !== undefined) {
              manager.unsubscribe(frame.threadId, sink);
              subscriptions.delete(frame.threadId);
            }
            sendRoster();
            return;
          }
          case 'unsubscribe': {
            markDismissed(frame.threadId);
            const sink = subscriptions.get(frame.threadId);
            if (sink !== undefined) {
              manager.unsubscribe(frame.threadId, sink);
              subscriptions.delete(frame.threadId);
            }
            return;
          }
          case 'prompt': {
            manager.sendPrompt(
              frame.threadId,
              frame.content,
              frame.attachments,
              frame.shownAs,
              frame.resendOfSeq,
            );
            send({ op: 'message_accepted', reqId: frame.reqId });
            return;
          }
          case 'steer': {
            manager.steerPrompt(frame.threadId, frame.content, frame.attachments);
            send({ op: 'message_accepted', reqId: frame.reqId });
            return;
          }
          case 'queue_edit': {
            const applied = manager.editQueued(frame.threadId, frame.id, frame.content);
            if (frame.reqId !== undefined) {
              if (applied) {
                send({ op: 'queue_edited', reqId: frame.reqId, threadId: frame.threadId });
              } else {
                sendError('not-ready', 'queued message already dispatched', {
                  reqId: frame.reqId,
                  threadId: frame.threadId,
                });
              }
            }
            return;
          }
          case 'queue_hold': {
            manager.holdQueued(frame.threadId, frame.id, frame.held, frame.pause);
            return;
          }
          case 'queue_remove': {
            manager.removeQueued(frame.threadId, frame.id);
            return;
          }
          case 'queue_send_now': {
            manager.sendQueuedNow(frame.threadId, frame.id);
            return;
          }
          case 'permission_response': {
            manager.respondPermission(frame.threadId, frame.requestId, frame.outcome);
            return;
          }
          case 'binary_consent_response': {
            manager.respondBinaryConsent(frame.threadId, frame.requestId, frame.outcome);
            return;
          }
          case 'runtime_consent_response': {
            manager.respondRuntimeConsent(frame.threadId, frame.requestId, frame.outcome);
            return;
          }
          case 'pi_bridge_consent_response': {
            manager.respondPiBridgeConsent(frame.threadId, frame.requestId, frame.outcome);
            return;
          }
          case 'project_trust_consent_response': {
            manager.respondProjectTrustConsent(frame.threadId, frame.requestId, frame.outcome);
            return;
          }
          case 'cancel': {
            manager.cancel(frame.threadId);
            return;
          }
          case 'set_mode': {
            answerConfigure(frame, await manager.setMode(frame.threadId, frame.modeId));
            return;
          }
          case 'rename': {
            const info = await manager.renameThread(frame.threadId, frame.title);
            if (!subscriptions.has(frame.threadId)) send({ op: 'info', info });
            return;
          }
          case 'set_config_option': {
            answerConfigure(
              frame,
              await manager.setConfigOption(frame.threadId, frame.configId, frame.value),
            );
            return;
          }
          case 'close': {
            markDismissed(frame.threadId);
            const sink = subscriptions.get(frame.threadId);
            if (sink !== undefined) {
              manager.unsubscribe(frame.threadId, sink);
              subscriptions.delete(frame.threadId);
            }
            await manager.closeThread(frame.threadId);
            sendRoster();
            return;
          }
          default:
            frame satisfies never;
        }
      } catch (err) {
        if (err instanceof ThreadOpError) {
          send(
            opErrorFrame(err, {
              reqId: 'reqId' in frame ? frame.reqId : undefined,
              threadId: 'threadId' in frame ? frame.threadId : undefined,
            }),
          );
        } else {
          log.error(
            { err, kind: 'frame-handler-failed', op: frame.op },
            '[acp-thread-socket] frame handling failed',
          );
          sendError('internal', 'internal error', {
            reqId: 'reqId' in frame ? (frame as { reqId?: string }).reqId : undefined,
            threadId: 'threadId' in frame ? frame.threadId : undefined,
          });
        }
      }
    })();
  });

  const subscribeTo = async (
    op: 'create' | 'subscribe' | 'resume',
    threadId: string,
    sinceSeq: number,
    replace = false,
  ): Promise<void> => {
    if (socket === 'closed') return;
    const existing = subscriptions.get(threadId);
    if (existing !== undefined) {
      if (!replace) return;
      manager.unsubscribe(threadId, existing);
      subscriptions.delete(threadId);
    }
    const sink = (frame: ThreadServerFrame): void => {
      if (subscriptions.get(threadId) === sink) send(frame);
    };
    subscriptions.set(threadId, sink);
    try {
      await manager.subscribe(threadId, sinceSeq, sink);
      if (subscriptions.get(threadId) !== sink) manager.unsubscribe(threadId, sink);
    } catch (err) {
      manager.unsubscribe(threadId, sink);
      if (subscriptions.get(threadId) !== sink) {
        if (!(err instanceof ThreadOpError)) {
          log.error({ err, threadId }, '[acp-thread-socket] superseded subscription failed');
        }
        return;
      }
      subscriptions.delete(threadId);
      if (err instanceof ThreadOpError) {
        send(opErrorFrame(err, { threadId }));
      } else {
        log.error(
          { err, kind: 'frame-handler-failed', op, threadId },
          '[acp-thread-socket] history subscription failed',
        );
        sendError('internal', 'internal error', { threadId });
      }
    }
  };

  ws.on('close', () => {
    socket = 'closed';
    if (sentIntent) manager.withdrawIntent(ws, 'owner-gone');
    for (const [threadId, sink] of subscriptions) {
      manager.unsubscribe(threadId, sink);
    }
    subscriptions.clear();
  });
  ws.on('error', (err) => {
    if ('code' in err && err.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') onOverflow?.();
    log.warn(
      {
        kind:
          'code' in err && err.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'
            ? 'frame-overflow'
            : 'transport-error',
      },
      '[acp-thread-socket] socket error',
    );
  });
}

interface ErrorFrameContext {
  readonly reqId?: string;
  readonly threadId?: string;
}

function opErrorFrame(err: ThreadOpError, extra: ErrorFrameContext): ThreadServerFrame {
  if (err instanceof ThreadRefusalError) {
    return { op: 'error', code: err.code, reason: err.reason, message: err.message, ...extra };
  }
  if (err.code === 'install-failed') {
    return {
      op: 'error',
      code: err.code,
      installReason: err.installReason,
      message: err.message,
      ...extra,
    };
  }
  return errorFrame(err.code, err.message, extra);
}

function errorFrame(
  code: ThreadErrorCode,
  message: string,
  extra?: ErrorFrameContext,
): ThreadServerFrame {
  return { op: 'error', code, message, ...extra };
}
