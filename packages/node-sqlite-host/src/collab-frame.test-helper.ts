import { MessageType } from '@hocuspocus/provider';
import * as encoding from 'lib0/encoding';
import { messageYjsUpdate } from 'y-protocols/sync';

export function syncUpdateFrame(docName: string, update: Uint8Array): Uint8Array {
  const frame = encoding.createEncoder();
  encoding.writeVarString(frame, docName);
  encoding.writeVarUint(frame, MessageType.Sync);
  encoding.writeVarUint(frame, messageYjsUpdate);
  encoding.writeVarUint8Array(frame, update);
  return encoding.toUint8Array(frame);
}
