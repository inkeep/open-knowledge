// FIXTURE: drives `lint-plugins/ok-rules/tests/no-config-dir-literal.uncached.test.mjs` via a
// shell-out to `pnpm exec oxlint`. Not part of the main lint: `__fixtures__/` is in
// `oxlint.config.ts#ignorePatterns`, and `__fixtures__/oxlint.fixtures.json` re-enables the rule.
//
// Nineteen positive cases (the rule MUST fire) and seventeen negative cases (it must NOT fire). The
// test asserts the count with exact equality, so both a weakened pattern and a widened one fail.
declare const home: string;
declare const root: string;
declare const name: string;
declare const prefix: string;
declare const sep: string;
declare const res: { ok: boolean };
declare function join(...parts: string[]): string;
declare function t(strings: TemplateStringsArray, ...values: unknown[]): string;
declare function msg(strings: TemplateStringsArray, ...values: unknown[]): string;

function positives() {
  // P1: a bare project config dir segment passed to a path join.
  const p1 = join(root, '.ok');
  // P2: a path that starts inside the config dir.
  const p2 = '.ok/config.yml';
  // P3: a home path spelled with a tilde.
  const p3 = '~/.ok/bin';
  // P4: a template literal that joins the dir onto an interpolated home.
  const p4 = `${home}/.ok/logs`;
  // P5: the retired hyphenated name spelled out.
  const p5 = '.open-knowledge';
  // P6: the retired hyphenated name inside a template literal.
  const p6 = `${home}/.open-knowledge/bin`;
  // P7: a regex literal anchored on the dir.
  const p7 = /^\.ok\/local\//u;
  // P8: a regex literal that matches the retired hyphenated name as a segment.
  const p8 = /(^|\/)\.open-knowledge(\/|$)/;
  // P9: a Windows path with backslash separators.
  const p9 = 'C:\\Users\\a\\.ok\\bin';
  // P10: a regex built from a string, whose source escapes the dot.
  const p10 = /\.ok\//;
  // P11: a watcher glob.
  const p11 = '**/.ok/**';
  // P12: a mixed-case spelling a case-insensitive filesystem treats as the same dir.
  const p12 = '.OK/config.yml';
  // P13: a template literal whose first chunk starts in the dir.
  const p13 = `.ok/${name}`;
  // P14: a later chunk that starts in the dir after an interpolated prefix.
  const p14 = `${prefix}.ok/templates/${name}`;
  // P15: the dir between two interpolated separators.
  const p15 = `${sep}.ok${sep}`;
  // P16: the dir as the last chunk, which reads the same after a separator as after a file stem.
  const p16 = `${sep}.ok`;
  // P17: a later chunk with Windows separators.
  const p17 = `${home}\\.ok\\bin`;
  // P18: a later chunk with a mixed-case spelling.
  const p18 = `${home}/.OK/bin`;
  // P19: a regex literal with a mixed-case spelling.
  const p19 = /^\.OK\//;
  // P20: the current name spelled out rather than imported.
  const p20 = '.openknowledge';
  // P21: the current name inside a template literal.
  const p21 = `${home}/.openknowledge/bin`;
  // P22: a regex literal that matches the current name as a segment.
  const p22 = /(^|\/)\.openknowledge(\/|$)/;
  return [
    p1,
    p2,
    p3,
    p4,
    p5,
    p6,
    p7,
    p8,
    p9,
    p10,
    p11,
    p12,
    p13,
    p14,
    p15,
    p16,
    p17,
    p18,
    p19,
    p20,
    p21,
    p22,
  ];
}

function negatives() {
  // N1: property access on a response, not a literal.
  const n1 = res.ok;
  // N2: a dotfile whose name only starts with .ok, a file name rather than the config dir.
  const n2 = '.okrc';
  // N3: a longer dotfile name that only starts with .ok.
  const n3 = '.okfile.json';
  // N4: the Pi lock suffix, which keeps its name.
  const n4 = 'skill.ok.lock';
  // N5: the shadow repo dir, which keeps its name.
  const n5 = '.git/ok/';
  // N6: bundle wrapper names and editor-config sentinels.
  const n6 = ['ok.sh', 'ok.cmd', '# ok-mcp-win-v2'];
  // N7: a regex that matches property access, not a path segment.
  const n7 = /res\.ok/;
  // N8: a dialog button label.
  const n8 = 'OK';
  // N9: a later chunk where a filename suffix runs past the dir name.
  const n9 = `${name}.ok.lock`;
  // N10: user-facing copy in a Lingui macro, which names the dir as prose.
  const n10 = t`Settings live in ~/.openknowledge/config.yml`;
  // N11: an HTTP header name.
  const n11 = 'x-ok-agent';
  // N12: a per-channel home name that merely starts with the dir name.
  const n12 = '.openknowledge-cloud';
  // N13: an error URN.
  const n13 = 'urn:ok:error:not-found';
  // N14: a dotted identifier inside a string.
  const n14 = 'response.ok';
  // N15: a regex for a word that merely starts with the dir name.
  const n15 = /\.okay/;
  // N16: user-facing copy in a Lingui msg macro.
  const n16 = msg`Settings live in ~/.openknowledge/config.yml`;
  // N17: a regex for a hyphenated name that merely starts with the dir name.
  const n17 = /\.ok-legacy\//;
  return [n1, n2, n3, n4, n5, n6, n7, n8, n9, n10, n11, n12, n13, n14, n15, n16, n17];
}

export { negatives, positives };
