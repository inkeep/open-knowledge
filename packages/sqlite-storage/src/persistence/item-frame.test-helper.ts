import * as Y from 'yjs';

export type FramedReferences =
  | { readonly origin: Y.ID; readonly rightOrigin?: Y.ID; readonly parent?: never }
  | { readonly origin?: never; readonly rightOrigin: Y.ID; readonly parent?: never }
  | { readonly origin?: never; readonly rightOrigin?: never; readonly parent: Y.ID };

export type FramedItem = { readonly id: Y.ID; readonly text: string } & FramedReferences;

export function frameHoldingItem({
  id,
  origin,
  rightOrigin,
  parent,
  text,
}: FramedItem): Uint8Array {
  const encoder = new Y.UpdateEncoderV1();
  const clientsInFrame = 1;
  const structsForClient = 1;
  const deletedClients = 0;
  encoder.writeLen(clientsInFrame);
  encoder.writeLen(structsForClient);
  encoder.writeClient(id.client);
  encoder.writeLen(id.clock);
  new Y.Item(
    id,
    null,
    origin ?? null,
    null,
    rightOrigin ?? null,
    parent ?? null,
    null,
    new Y.ContentString(text),
  ).write(encoder, 0);
  encoder.writeLen(deletedClients);
  return encoder.toUint8Array();
}
