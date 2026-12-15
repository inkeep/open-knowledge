import type { WriterActor } from '@inkeep/openknowledge-server/storage-runtime';

export const SOCKET_EDITOR_ID = 'principal-socket-editor';

export const SOCKET_EDITOR_WRITER: WriterActor = {
  principalId: SOCKET_EDITOR_ID,
  clientId: null,
  connectionType: 'browser',
  sessionId: null,
  sessionName: null,
};

export const SOCKET_EDITOR_CONTEXT = {
  principalId: SOCKET_EDITOR_ID,
  tabSessionId: 'tab-socket-editor',
  writer: SOCKET_EDITOR_WRITER,
} as const;

export function socketEditorContext(principalId: string, tabSessionId: string) {
  return {
    principalId,
    tabSessionId,
    writer: { ...SOCKET_EDITOR_WRITER, principalId },
  };
}
