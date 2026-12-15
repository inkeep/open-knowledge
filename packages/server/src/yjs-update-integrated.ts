import * as Y from 'yjs';

type DecodedUpdate = ReturnType<typeof Y.decodeUpdate>;
type StructStore = Y.Doc['store'];

function structsAreIntegrated(store: StructStore, update: DecodedUpdate): boolean {
  for (const struct of update.structs) {
    if (Y.getState(store, struct.id.client) < struct.id.clock + struct.length) return false;
  }
  return true;
}

function deletionsAreApplied(store: StructStore, update: DecodedUpdate): boolean {
  for (const [client, deletions] of update.ds.clients) {
    const structs = store.clients.get(client);
    const state = Y.getState(store, client);
    let cursor = -1;
    let previousClock = 0;
    for (const { clock, len } of deletions) {
      const end = clock + len;
      if (len <= 0 || structs === undefined || end > state || clock < previousClock) return false;
      previousClock = clock;
      if (cursor < 0) cursor = Y.findIndexSS(structs, clock);
      while (structs[cursor].id.clock + structs[cursor].length <= clock) cursor++;
      for (let index = cursor; index < structs.length && structs[index].id.clock < end; index++) {
        if (!structs[index].deleted) return false;
      }
    }
  }
  return true;
}

export function isYjsUpdateIntegrated(document: Y.Doc, update: DecodedUpdate): boolean {
  return (
    structsAreIntegrated(document.store, update) && deletionsAreApplied(document.store, update)
  );
}
