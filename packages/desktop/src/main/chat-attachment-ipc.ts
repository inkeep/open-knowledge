import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { createHandler } from '../shared/ipc-handler.ts';
import type { createChatAttachments } from './chat-attachments.ts';

export function registerChatAttachmentIpc(opts: {
  ipc: IpcMain;
  attachments: ReturnType<typeof createChatAttachments>;
  brainForSender(event: IpcMainInvokeEvent): string | null;
}): void {
  createHandler(opts.ipc)('ok:chat-attachments:dispatch', (event, request) => {
    const brain = opts.brainForSender(event);
    if (brain === null) return { ok: false, reason: 'not-allowed' };
    return opts.attachments.dispatch(brain, request);
  });
}
