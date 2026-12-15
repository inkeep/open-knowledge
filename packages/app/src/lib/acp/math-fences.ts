import { createCodeFenceTracker } from '@inkeep/openknowledge-core/utils/code-fence-tracker';

const MATH_OPENER = /^( {0,3})\$\$(.*)$/;
const BARE_FENCE = /^ {0,3}\$\$\s*$/;
const MATH_CLOSER = /^(.*?)\$\$\s*$/;

export function settleMathFences(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const isFenced = createCodeFenceTracker();
  const inCode = lines.map((line) => isFenced(line));
  const nextBare = new Array<number>(lines.length).fill(-1);
  const nextCloser = new Array<number>(lines.length).fill(-1);
  for (let index = lines.length - 2; index >= 0; index -= 1) {
    const next = lines[index + 1] ?? '';
    if (inCode[index + 1]) continue;
    nextBare[index] = BARE_FENCE.test(next) ? index + 1 : (nextBare[index + 1] ?? -1);
    if (next.trim() !== '')
      nextCloser[index] = MATH_CLOSER.test(next) ? index + 1 : (nextCloser[index + 1] ?? -1);
  }
  const settled: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const opener = inCode[index] ? null : MATH_OPENER.exec(line);
    const rest = opener?.[2] ?? '';
    if (opener === null || rest.includes('$$')) {
      settled.push(line);
      continue;
    }
    const indent = opener[1] ?? '';
    const bareClose = rest.trim() === '' ? (nextBare[index] ?? -1) : -1;
    if (bareClose !== -1) {
      settled.push(...lines.slice(index, bareClose + 1));
      index = bareClose;
      continue;
    }
    const closeAt = nextCloser[index] ?? -1;
    if (closeAt === -1) {
      settled.push(`${indent}\\$\\$${rest}`);
      continue;
    }
    settled.push(`${indent}$$`);
    if (rest.trim() !== '') settled.push(`${indent}${rest.trim()}`);
    settled.push(...lines.slice(index + 1, closeAt));
    const lastLine = MATH_CLOSER.exec(lines[closeAt] ?? '')?.[1] ?? '';
    if (lastLine.trim() !== '') settled.push(lastLine);
    settled.push(`${indent}$$`);
    index = closeAt;
  }
  return settled.join('\n');
}
