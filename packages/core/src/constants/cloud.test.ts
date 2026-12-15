import { expect, test } from 'vitest';
import { documentSourceBytes, parseCloudContentOrigin } from './cloud.ts';

test.each([
  ['empty', ''],
  ['ASCII', '# Notes\n\nplain text\n'],
  ['two-byte characters', 'café naïve'],
  ['three-byte characters', '漢字 — “quoted”'],
  ['surrogate pairs', 'smile 😀 and 🏴󠁧󠁢󠁥󠁮󠁧󠁿'],
  ['a lone high surrogate', 'broken \ud83d here'],
  ['a lone low surrogate', 'broken \ude00 here'],
  ['a high surrogate at the end', 'trailing \ud83d'],
  ['reversed surrogates', '\ude00\ud83d'],
  ['the last one-byte character', '\u007f'],
  ['the first two-byte character', '\u0080'],
  ['the last two-byte character', '\u07ff'],
  ['the first three-byte character', '\u0800'],
  ['the last character before the surrogates', '\ud7ff'],
  ['the first character after the surrogates', '\ue000'],
  ['the last three-byte character', '\uffff'],
  ['the first and last high surrogates before a low one', '\ud800\udc00\udbff\udfff'],
  ['two low surrogates', '\udc00\udfff'],
  ['two high surrogates', '\ud800\udbff'],
])('document source bytes count %s as UTF-8 encodes them', (_, text) => {
  expect(documentSourceBytes(text)).toBe(new TextEncoder().encode(text).byteLength);
});

const LOOPBACK_DEPLOYMENT = new URL('http://127.0.0.1:8787/mcp');
const REMOTE_DEPLOYMENT = new URL('https://cloud.example.test/mcp');

test.each([
  ['a loopback rig declaring its loopback host', LOOPBACK_DEPLOYMENT, 'http://localhost:8787'],
  [
    'a localhost rig declaring its 127.0.0.1 host',
    new URL('http://localhost:8787/mcp'),
    'http://127.0.0.1:8788',
  ],
  ['a remote deployment declaring an https host', REMOTE_DEPLOYMENT, 'https://files.example.test'],
  ['a loopback rig declaring an https host', LOOPBACK_DEPLOYMENT, 'https://localhost:8787'],
])('content origin declaration from %s is accepted unchanged', (_, deployment, origin) => {
  expect(parseCloudContentOrigin({ origin }, deployment)).toEqual({ origin });
});

test.each([
  [
    'a loopback rig declaring a non-loopback http host',
    LOOPBACK_DEPLOYMENT,
    'http://files.example.test',
  ],
  [
    'a loopback rig declaring a host that only starts with localhost',
    LOOPBACK_DEPLOYMENT,
    'http://localhost.example.test',
  ],
  ['a remote deployment declaring a loopback host', REMOTE_DEPLOYMENT, 'http://localhost:8787'],
  ['a remote deployment declaring a 127.x host', REMOTE_DEPLOYMENT, 'http://127.0.0.1:8787'],
  [
    'a loopback rig declaring a 127.0.0.1-prefixed name',
    LOOPBACK_DEPLOYMENT,
    'http://127.0.0.1.attacker.test',
  ],
  [
    'a remote deployment on a 127.0.0.1-prefixed name declaring a loopback host',
    new URL('https://127.0.0.1.attacker.test/mcp'),
    'http://localhost:8787',
  ],
  [
    'an IPv6 loopback rig, which the sign-in rule refuses over http',
    new URL('http://[::1]:8787/mcp'),
    'http://[::1]:8788',
  ],
  [
    'a loopback rig declaring another 127.x host, which the sign-in rule refuses over http',
    LOOPBACK_DEPLOYMENT,
    'http://127.0.0.2:8788',
  ],
  [
    'a remote http deployment on a loopback-looking name',
    new URL('http://localhost.example.test/mcp'),
    'http://localhost:8787',
  ],
])('content origin declaration from %s is refused', (_, deployment, origin) => {
  expect(parseCloudContentOrigin({ origin }, deployment)).toBeNull();
});
