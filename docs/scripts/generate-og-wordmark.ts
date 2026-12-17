import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const svg = readFileSync(path.join(root, 'public', 'ok-wordmark.svg'));
const dataUrl = `data:image/svg+xml;base64,${svg.toString('base64')}`;

const out = `export const OK_WORDMARK_DATA_URL =\n  '${dataUrl}';\n`;
writeFileSync(path.join(root, 'src', 'lib', 'ok-wordmark.data.ts'), out);
console.log(
  `wrote src/lib/ok-wordmark.data.ts (${dataUrl.length} chars from ${svg.length} svg bytes)`,
);
