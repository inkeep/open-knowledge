import * as Y from 'yjs';

function validPositionId(id: Y.ID): boolean {
  return (
    Number.isSafeInteger(id.client) &&
    id.client >= 0 &&
    Number.isSafeInteger(id.clock) &&
    id.clock >= 0
  );
}

export function readRelativePosition(raw: unknown): Y.RelativePosition | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const position = raw instanceof Y.RelativePosition ? raw : Y.createRelativePositionFromJSON(raw);
  if (!Number.isSafeInteger(position.assoc)) return null;
  if (position.item !== null) return validPositionId(position.item) ? position : null;
  if (position.tname !== null) return typeof position.tname === 'string' ? position : null;
  return position.type !== null && validPositionId(position.type) ? position : null;
}
