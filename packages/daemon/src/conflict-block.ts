const BLOCK_START = /^<{7}(?: |$)/;
const BLOCK_SEPARATOR = /^={7}$/;
const BLOCK_END = /^>{7}(?: |$)/;

type BlockStage = 'outside' | 'opened' | 'separated';

export function containsConflictBlock(content: string): boolean {
  let stage: BlockStage = 'outside';
  for (const rawLine of content.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (stage === 'outside') {
      if (BLOCK_START.test(line)) stage = 'opened';
    } else if (stage === 'opened') {
      if (BLOCK_SEPARATOR.test(line)) stage = 'separated';
    } else if (BLOCK_END.test(line)) {
      return true;
    }
  }
  return false;
}
