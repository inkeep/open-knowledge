import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import {
  DEFAULT_COMPONENTS_MODULE,
  DEFAULT_COMPONENTS_SOURCE,
  generateDefaultComponentsModule,
  isDefaultComponentsModuleCurrent,
} from './generate-default-components.ts';

const SUMMARY = 'A live snapshot of an Excalidraw board in the brain.';
const TAB_LABEL_DOC = '  /** The text on the tab. */\n';

function editedSource(...edits: readonly (readonly [string, string])[]): string {
  let source = readFileSync(DEFAULT_COMPONENTS_SOURCE, 'utf8');
  for (const [from, to] of edits) {
    expect(source).toContain(from);
    source = source.replace(from, to);
  }
  return source;
}

test('regenerating the default components module gives the same bytes', () => {
  expect(generateDefaultComponentsModule()).toBe(generateDefaultComponentsModule());
});

test('the committed default components module matches default-components.tsx', () => {
  expect(
    isDefaultComponentsModuleCurrent(readFileSync(DEFAULT_COMPONENTS_MODULE, 'utf8')),
    'Run pnpm generate:default-components and commit packages/core/src/registry/default-components.generated.ts.',
  ).toBe(true);
});

test('a changed TSDoc summary makes the module stale until it is regenerated', () => {
  const sourceText = editedSource([SUMMARY, 'A live picture of an Excalidraw board in the brain.']);
  const committed = readFileSync(DEFAULT_COMPONENTS_MODULE, 'utf8');
  expect(isDefaultComponentsModuleCurrent(committed, { sourceText })).toBe(false);

  const directory = mkdtempSync(join(tmpdir(), 'ok-default-components-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const regeneratedPath = join(directory, 'default-components.generated.ts');
  writeFileSync(regeneratedPath, generateDefaultComponentsModule({ sourceText }));
  const regenerated = readFileSync(regeneratedPath, 'utf8');
  expect(regenerated).toContain('A live picture of an Excalidraw board in the brain.');
  expect(isDefaultComponentsModuleCurrent(regenerated, { sourceText })).toBe(true);
  expect(isDefaultComponentsModuleCurrent(regenerated)).toBe(false);
});

test('a changed prop TSDoc becomes the description of that prop', () => {
  const sourceText = editedSource([TAB_LABEL_DOC, '  /** The words on the tab. */\n']);
  const committed = readFileSync(DEFAULT_COMPONENTS_MODULE, 'utf8');
  expect(isDefaultComponentsModuleCurrent(committed, { sourceText })).toBe(false);
  expect(generateDefaultComponentsModule({ sourceText })).toContain(
    "description: 'The words on the tab.'",
  );
});

test('a default component prop with no TSDoc stops the generator', () => {
  const sourceText = editedSource([TAB_LABEL_DOC, '']);
  expect(() => generateDefaultComponentsModule({ sourceText })).toThrow(
    'Every default component prop needs a TSDoc description: Tab.label',
  );
});

test('a default @example that is not one block of its component stops the generator', () => {
  const sourceText = editedSource([
    '   * <Excalidraw src="./boards/flow.excalidraw" />',
    '   * <Embed src="https://example.com/demo" />',
  ]);
  expect(() => generateDefaultComponentsModule({ sourceText })).toThrow(
    'Excalidraw @example must be one <Excalidraw> block, but it parses to <Embed>.',
  );
});

test('a renderer whose props the analyzer cannot read stops the generator with only that problem', () => {
  const sourceText = editedSource(['  Callout,\n', "  Callout: 'callout',\n"]);
  expect(() => generateDefaultComponentsModule({ sourceText })).toThrow(
    /^Default components have problems:\n[^\n]*default-components\.tsx:\d+ The analyzer cannot read the props of this renderer from its type\.$/,
  );
});

test('a component map that is not static stops the generator with only that problem', () => {
  const sourceText = editedSource(
    ['export const defaultComponents = {', 'export const defaultComponents = Object.assign({}, {'],
    ['\n};\n', '\n});\n'],
  );
  expect(() => generateDefaultComponentsModule({ sourceText })).toThrow(
    /^Default components have problems:\n[^\n]*default-components\.tsx:\d+ defaultComponents must resolve to a static component object\.$/,
  );
});

test('a spread that is not static stops the generator with only that problem', () => {
  const sourceText = editedSource([
    'export const defaultComponents = {',
    'interface ExtraProps {\n  /** The extra text. */\n  text?: string;\n}\n\nfunction Extra(props: ExtraProps) {\n  return props.text ?? null;\n}\n\nconst extraComponents = Object.assign({}, { Extra });\n\nexport const defaultComponents = {\n  ...extraComponents,',
  ]);
  expect(() => generateDefaultComponentsModule({ sourceText })).toThrow(
    /^Default components have problems:\n[^\n]*default-components\.tsx:\d+ Spread entries must resolve to a static object\.$/,
  );
});

test('an override of a missing prop, a hint its prop type does not take, and comments outside the component TSDoc stop the generator', () => {
  const sourceText = editedSource(
    ['referrerpolicy: { advanced: true },', 'referrerPolicy: { advanced: true },'],
    [
      'collapsible: { defaultValue: false, advanced: true },',
      'collapsible: { defaultValue: false, advanced: true, iconPicker: true },',
    ],
    [
      'export function UnregisteredComponent',
      '// Shown for a tag that no component matches.\ninterface UnregisteredProps {\n  /** The unknown tag body. */\n  children?: ReactNode;\n}\n\nexport function UnregisteredComponent',
    ],
  );
  expect(() => generateDefaultComponentsModule({ sourceText })).toThrow(
    /default-components\.tsx:\d+ Comments in this file are TSDoc on a component, on a prop or on openKnowledge\. Remove this comment\.\n.*:\d+ Comments in this file are TSDoc on a component, on a prop or on openKnowledge\. Remove this comment\.\n.*Callout override props\.collapsible\.iconPicker does not apply to a boolean prop\.\n.*img override props\.referrerPolicy names no prop of img\.$/,
  );
});
