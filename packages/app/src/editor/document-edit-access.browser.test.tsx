import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test, vi } from 'vitest';
import {
  enter,
  type Inputs,
  resetEditAccessInputsAround,
  STATES,
} from './document-edit-access.test-helper';

vi.mock('@/lib/data/resource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/data/resource')>()),
  useResource: () => undefined,
}));

resetEditAccessInputsAround();

const EDITS = 'doc=EC chrome=EC canEdit=y hasEdit=y files=all';
const VIEWS = 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only';
const COMMENTS = 'doc=-C chrome=-C canEdit=n hasEdit=n files=view-only';

describe('the brain access answer, with nothing else holding the page', () => {
  test.each([
    { entry: 'none', hint: 'none', answer: `${VIEWS} capacity=n` },
    { entry: 'none', hint: 'editor', answer: `${EDITS} capacity=y` },
    { entry: 'none', hint: 'viewer', answer: `${VIEWS} capacity=n` },
    { entry: 'none', hint: 'commenter', answer: `${COMMENTS} capacity=n` },
    { entry: 'editor', hint: 'none', answer: `${EDITS} capacity=n` },
    { entry: 'editor', hint: 'editor', answer: `${EDITS} capacity=y` },
    { entry: 'editor', hint: 'viewer', answer: `${VIEWS} capacity=n` },
    { entry: 'editor', hint: 'commenter', answer: `${COMMENTS} capacity=n` },
    { entry: 'viewer', hint: 'none', answer: `${VIEWS} capacity=n` },
    { entry: 'viewer', hint: 'editor', answer: `${EDITS} capacity=y` },
    { entry: 'viewer', hint: 'viewer', answer: `${VIEWS} capacity=n` },
    { entry: 'viewer', hint: 'commenter', answer: `${COMMENTS} capacity=n` },
    { entry: 'commenter', hint: 'none', answer: `${COMMENTS} capacity=n` },
    { entry: 'commenter', hint: 'editor', answer: `${EDITS} capacity=y` },
    { entry: 'commenter', hint: 'viewer', answer: `${VIEWS} capacity=n` },
    { entry: 'commenter', hint: 'commenter', answer: `${COMMENTS} capacity=n` },
  ] as const)('on Cloud, entry answer $entry with hint $hint', ({ entry, hint, answer }) => {
    expect(enter({ entry, hint })).toBe(answer);
  });

  test.each([
    { entry: 'none', hint: 'none', answer: `${EDITS} capacity=n` },
    { entry: 'none', hint: 'editor', answer: `${EDITS} capacity=n` },
    { entry: 'editor', hint: 'editor', answer: `${EDITS} capacity=n` },
    { entry: 'none', hint: 'viewer', answer: `${VIEWS} capacity=n` },
  ] as const)('on a local host, entry answer $entry with hint $hint', ({ entry, hint, answer }) => {
    expect(enter({ entry, hint, host: 'local' })).toBe(answer);
  });
});

type State = keyof typeof STATES;
type Overlay = Omit<Inputs, 'entry' | 'hint' | 'host'>;

const OVERLAYS: ReadonlyArray<{
  readonly name: string;
  readonly overlay: Overlay;
  readonly answers: Record<State, string>;
}> = [
  {
    name: 'a shared-file view whose answer says a share lets you only view it',
    overlay: {
      fileView: true,
      fileCapabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false })
        .capabilities,
    },
    answers: {
      editor: 'doc=-- chrome=-- canEdit=y hasEdit=y files=all capacity=y',
      viewer: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
      commenter: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
      loading: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
    },
  },
  {
    name: 'a shared-file view whose answer says your brain role lets you edit it',
    overlay: {
      fileView: true,
      fileCapabilities: documentCapabilities({
        kind: 'brain_role',
        role: 'editor',
        workspaceReadOnly: false,
      }).capabilities,
    },
    answers: {
      editor: 'doc=-C chrome=-C canEdit=y hasEdit=y files=all capacity=y',
      viewer: 'doc=-C chrome=-C canEdit=n hasEdit=n files=view-only capacity=n',
      commenter: 'doc=-C chrome=-C canEdit=n hasEdit=n files=view-only capacity=n',
      loading: 'doc=-C chrome=-C canEdit=n hasEdit=n files=view-only capacity=n',
    },
  },
  {
    name: 'a shared-file view on its read-only connection whose answer says your brain role lets you edit it',
    overlay: {
      fileView: true,
      readOnlyProvider: true,
      fileCapabilities: documentCapabilities({
        kind: 'brain_role',
        role: 'editor',
        workspaceReadOnly: false,
      }).capabilities,
    },
    answers: {
      editor: 'doc=-C chrome=-C canEdit=n hasEdit=n files=all capacity=y',
      viewer: 'doc=-C chrome=-C canEdit=n hasEdit=n files=view-only capacity=n',
      commenter: 'doc=-C chrome=-C canEdit=n hasEdit=n files=view-only capacity=n',
      loading: 'doc=-C chrome=-C canEdit=n hasEdit=n files=view-only capacity=n',
    },
  },
  {
    name: 'a read-only provider',
    overlay: { readOnlyProvider: true },
    answers: {
      editor: 'doc=-- chrome=EC canEdit=n hasEdit=n files=all capacity=y',
      viewer: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
      commenter: 'doc=-- chrome=-C canEdit=n hasEdit=n files=view-only capacity=n',
      loading: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
    },
  },
  {
    name: 'an app update required',
    overlay: { updateRequired: true },
    answers: {
      editor: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=y',
      viewer: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
      commenter: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
      loading: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
    },
  },
  {
    name: 'the open check running',
    overlay: { phase: 'checking' },
    answers: {
      editor: 'doc=-C:checking chrome=EC:checking canEdit=n hasEdit=y files=all capacity=y',
      viewer: 'doc=--:checking chrome=--:checking canEdit=n hasEdit=n files=view-only capacity=n',
      commenter:
        'doc=-C:checking chrome=-C:checking canEdit=n hasEdit=n files=view-only capacity=n',
      loading: 'doc=--:checking chrome=--:checking canEdit=n hasEdit=n files=view-only capacity=n',
    },
  },
  {
    name: 'a failed open check',
    overlay: { phase: 'failed' },
    answers: {
      editor: 'doc=-C:failed chrome=EC:failed canEdit=n hasEdit=y files=all capacity=y',
      viewer: 'doc=--:failed chrome=--:failed canEdit=n hasEdit=n files=view-only capacity=n',
      commenter: 'doc=-C:failed chrome=-C:failed canEdit=n hasEdit=n files=view-only capacity=n',
      loading: 'doc=--:failed chrome=--:failed canEdit=n hasEdit=n files=view-only capacity=n',
    },
  },
  {
    name: 'a Brain still being set up',
    overlay: { pendingBrain: true },
    answers: {
      editor: 'doc=EC chrome=EC canEdit=y hasEdit=y files=setting-up capacity=y',
      viewer: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
      commenter: 'doc=-C chrome=-C canEdit=n hasEdit=n files=view-only capacity=n',
      loading: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
    },
  },
  {
    name: 'a shared-file view while the open check runs',
    overlay: { fileView: true, phase: 'checking' },
    answers: {
      editor: 'doc=-- chrome=-- canEdit=n hasEdit=y files=all capacity=y',
      viewer: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
      commenter: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
      loading: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
    },
  },
  {
    name: 'a read-only provider while the open check runs',
    overlay: { readOnlyProvider: true, phase: 'checking' },
    answers: {
      editor: 'doc=-- chrome=EC:checking canEdit=n hasEdit=n files=all capacity=y',
      viewer: 'doc=-- chrome=--:checking canEdit=n hasEdit=n files=view-only capacity=n',
      commenter: 'doc=-- chrome=-C:checking canEdit=n hasEdit=n files=view-only capacity=n',
      loading: 'doc=-- chrome=--:checking canEdit=n hasEdit=n files=view-only capacity=n',
    },
  },
  {
    name: 'an app update required while the open check runs',
    overlay: { updateRequired: true, phase: 'checking' },
    answers: {
      editor: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=y',
      viewer: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
      commenter: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
      loading: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
    },
  },
  {
    name: 'an app update required while a Brain is set up',
    overlay: { updateRequired: true, pendingBrain: true },
    answers: {
      editor: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=y',
      viewer: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
      commenter: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
      loading: 'doc=-- chrome=-- canEdit=n hasEdit=n files=view-only capacity=n',
    },
  },
];

const OVERLAY_CASES = OVERLAYS.flatMap(({ name, overlay, answers }) =>
  (Object.keys(STATES) as State[]).map((state) => ({
    name,
    state,
    overlay,
    answer: answers[state],
  })),
);

describe('what else holds the page, over each brain access answer', () => {
  test.each(OVERLAY_CASES)('$name, for a Cloud $state', ({ state, overlay, answer }) => {
    expect(enter({ ...STATES[state], ...overlay })).toBe(answer);
  });
});
