import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { createDeviceSkillsApi } from '@inkeep/openknowledge-server/device-skills-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { act, cleanup, createEvent, fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { Button } from '@/components/ui/button';
import { hideDeviceSkills, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { serveDeviceSkillsFrom } from '@/lib/device-skills-home.test-helper';
import type { Notice } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { SkillFileDraft } from './SkillFileViewer.tsx';

const toastError = vi.fn();
vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show: (notice: Notice) => {
        if (notice.tone === 'error') toastError(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});
const openTarget = vi.fn();
vi.doMock('@/editor/DocumentContext', () => ({ useDocumentContext: () => ({ openTarget }) }));

const { setBrainRuntime } = await import('@/lib/runtime-profile');
const { SkillFileViewer } = await import('./SkillFileViewer.tsx');
const { TextViewer } = await import('./TextViewer.tsx');
const { useCreateBlankSkill } = await import('@/hooks/use-create-blank-skill');
const { toast } = await import('@/lib/toast');

const SKILL_MD = '---\nname: pdf\ndescription: Fill PDFs.\nlicense: MIT\n---\n# PDF\n';
const GUIDE_MD = '# Guide\n';
const FILE_READ = 'GET /v1/local/device/skills/pdf/files';
const FILE_SAVE = 'PUT /v1/local/device/skills/pdf/files';
const NOT_SAVED_LINE = 'Not saved. Your edits stay here until you click Save.';

const CHANGED_SINCE_OPENED =
  'This file changed since you opened it, so your edits were not saved. Copy them, then reload the latest version.';

let home = '';
let served: ReturnType<typeof serveDeviceSkillsFrom>;

function seed(): void {
  rmSync(join(home, '.claude'), { recursive: true, force: true });
  rmSync(join(home, '.agents'), { recursive: true, force: true });
  for (const [rel, text] of [
    ['.claude/skills/pdf/SKILL.md', SKILL_MD],
    ['.claude/skills/pdf/references/guide.md', GUIDE_MD],
  ] as const) {
    mkdirSync(dirname(join(home, rel)), { recursive: true });
    writeFileSync(join(home, rel), text);
  }
}

function onDisk(rel: string): string {
  return readFileSync(join(home, '.claude/skills/pdf', rel), 'utf-8');
}

function writeOutside(text: string): void {
  writeFileSync(join(home, '.claude/skills/pdf/SKILL.md'), text);
}

function returnToWindow(): void {
  act(() => {
    window.dispatchEvent(new Event('focus'));
  });
}

function reachThisComputer(): void {
  setBrainRuntime(true);
  served = serveDeviceSkillsFrom(home);
}

function fileRequests(): string[] {
  return served.skillRequests.filter((request) => request.endsWith('/pdf/files'));
}

function editorText(container: HTMLElement): string {
  const editor = container.querySelector<HTMLElement>('.cm-editor');
  if (!editor) throw new Error('no editor mounted');
  return EditorView.findFromDOM(editor)?.state.doc.toString() ?? '';
}

async function editableView(container: HTMLElement): Promise<EditorView> {
  await waitFor(() => expect(container.querySelector('.cm-editor')).not.toBeNull());
  const editor = container.querySelector<HTMLElement>('.cm-editor');
  const view = editor ? EditorView.findFromDOM(editor) : null;
  if (!view) throw new Error('no editor view');
  if (view.state.readOnly) throw new Error('the editor refuses typing');
  return view;
}

async function typeAtEnd(container: HTMLElement, text: string): Promise<void> {
  const view = await editableView(container);
  act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: text } }));
}

function FileTabs() {
  const [path, setPath] = useState('SKILL.md');
  const [drafts, setDrafts] = useState<Record<string, SkillFileDraft>>({});
  return (
    <>
      <Button onClick={() => setPath('SKILL.md')}>Skill file</Button>
      <Button onClick={() => setPath('references/guide.md')}>Guide file</Button>
      <SkillFileViewer
        key={path}
        scope="global"
        name="pdf"
        path={path}
        savedDraft={drafts[path] ?? null}
        onDraftChange={(value) =>
          setDrafts((current) => {
            const next = typeof value === 'function' ? value(current[path] ?? null) : value;
            if (next === null) {
              const updated = { ...current };
              delete updated[path];
              return updated;
            }
            return { ...current, [path]: next };
          })
        }
      />
    </>
  );
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'ok-machine-edit-'));
});

afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubGlobal('CSS', globalThis.CSS ?? {});
  seed();
  toastError.mockReset();
  openTarget.mockReset();
});

afterEach(() => {
  cleanup();
  toast.clearAll();
  vi.unstubAllGlobals();
  setBrainRuntime(false);
});

describe('a global skill file in a window that reaches this computer', () => {
  test('returning to Preview after Edit ends the previous prose find session', async () => {
    reachThisComputer();
    const { container } = renderWithI18n(
      <SkillFileViewer scope="global" name="pdf" path="SKILL.md" />,
    );
    await screen.findByRole('heading', { name: 'PDF' });
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.change(screen.getByRole('textbox', { name: 'Find in file' }), {
      target: { value: 'PDF' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(editorText(container)).toBe(SKILL_MD));
    expect(screen.queryByRole('textbox', { name: 'Find in file' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByRole('heading', { name: 'PDF' });
    expect(screen.queryByRole('textbox', { name: 'Find in file' })).toBeNull();
  });

  test('global Markdown opens rendered and previews unsaved edits without changing the file', async () => {
    reachThisComputer();
    const { container } = renderWithI18n(
      <SkillFileViewer scope="global" name="pdf" path="SKILL.md" />,
    );
    await screen.findByRole('heading', { name: 'PDF' });
    expect(container.querySelector('.cm-editor')).toBeNull();
    expect(container.textContent).toContain('Fill PDFs.');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(editorText(container)).toBe(SKILL_MD));
    const sourceFind = createEvent.keyDown(window, { key: 'f', ctrlKey: true, cancelable: true });
    fireEvent(window, sourceFind);
    expect(sourceFind.defaultPrevented).toBe(false);
    await typeAtEnd(container, '\n## Unsaved instructions\n');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByRole('heading', { name: 'Unsaved instructions' });
    const proseFind = createEvent.keyDown(window, { key: 'f', ctrlKey: true, cancelable: true });
    fireEvent(window, proseFind);
    expect(proseFind.defaultPrevented).toBe(true);
    expect(screen.getByRole('textbox', { name: 'Find in file' })).toBeDefined();
    expect(container.querySelector('.cm-editor')).toBeNull();
    expect(onDisk('SKILL.md')).toBe(SKILL_MD);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() =>
      expect(editorText(container)).toBe(`${SKILL_MD}\n## Unsaved instructions\n`),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onDisk('SKILL.md')).toBe(`${SKILL_MD}\n## Unsaved instructions\n`));
  });

  test('a new global skill opens an editable SKILL.md on this machine', async () => {
    reachThisComputer();
    let createBlank: ReturnType<typeof useCreateBlankSkill>['createBlank'] | undefined;
    function Creator() {
      createBlank = useCreateBlankSkill().createBlank;
      return null;
    }
    renderWithI18n(<Creator />);
    await act(async () => {
      await createBlank?.('global', { name: 'global-new', description: 'New global skill.' });
    });

    expect(openTarget).toHaveBeenCalledWith(
      {
        kind: 'skill-file',
        target: 'global/global-new/SKILL.md',
        scope: 'global',
        name: 'global-new',
        path: 'SKILL.md',
        initialView: 'source',
      },
      { disposition: 'permanent' },
    );
    expect(window.location.hash).toBe('#/__skill-file__/global/global-new/SKILL.md');
    const created = readFileSync(join(home, '.agents/skills/global-new/SKILL.md'), 'utf-8');
    const { container } = renderWithI18n(
      <SkillFileViewer scope="global" name="global-new" path="SKILL.md" />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(editorText(container)).toBe(created));
    await typeAtEnd(container, '\nUse this skill.\n');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(readFileSync(join(home, '.agents/skills/global-new/SKILL.md'), 'utf-8')).toBe(
        `${created}\nUse this skill.\n`,
      ),
    );
  });

  test('SKILL.md edits save to this machine byte for byte and the view reloads', async () => {
    reachThisComputer();
    const noOutsideChecks = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    onTestFinished(() => noOutsideChecks.mockRestore());
    const { container } = renderWithI18n(
      <SkillFileViewer scope="global" name="pdf" path="SKILL.md" />,
    );
    await screen.findByRole('heading', { name: 'PDF' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(editorText(container)).toBe(SKILL_MD));
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toHaveProperty('disabled', true);
    expect(container.textContent).not.toContain('Read-only');

    await typeAtEnd(container, 'Use the form tool.\n');
    expect(save).toHaveProperty('disabled', false);
    fireEvent.click(save);

    const saved = `${SKILL_MD}Use the form tool.\n`;
    await waitFor(() => expect(onDisk('SKILL.md')).toBe(saved));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true),
    );
    await waitFor(() => expect(editorText(container)).toBe(saved));
    expect(fileRequests()).toEqual([FILE_READ, FILE_READ, FILE_READ, FILE_SAVE, FILE_READ]);
    expect(toastError).not.toHaveBeenCalled();
  });

  test('bundle file edits save to this machine', async () => {
    reachThisComputer();
    const { container } = renderWithI18n(
      <SkillFileViewer scope="global" name="pdf" path="references/guide.md" />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(editorText(container)).toBe(GUIDE_MD));
    await typeAtEnd(container, 'Step one.\n');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onDisk('references/guide.md')).toBe(`${GUIDE_MD}Step one.\n`));
  });

  test('a failed save keeps the edit and says why', async () => {
    reachThisComputer();
    const { container } = renderWithI18n(
      <SkillFileViewer scope="global" name="pdf" path="SKILL.md" />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(editorText(container)).toBe(SKILL_MD));
    await typeAtEnd(container, 'Lost?\n');
    rmSync(join(home, '.claude/skills/pdf'), { recursive: true, force: true });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(renderedMessageText(toastError.mock.calls[0]?.[0])).toContain("Couldn't save SKILL.md");
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false);
    expect(editorText(container)).toBe(`${SKILL_MD}Lost?\n`);
    expect(screen.getByText(NOT_SAVED_LINE).closest('[role="status"]')).not.toBeNull();

    mkdirSync(join(home, '.claude/skills/pdf'), { recursive: true });
    writeOutside(SKILL_MD);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onDisk('SKILL.md')).toBe(`${SKILL_MD}Lost?\n`));
    await waitFor(() => expect(screen.queryByText(NOT_SAVED_LINE)).toBeNull());
    expect(toastError).toHaveBeenCalledTimes(1);
  });

  test('text typed while a save is pending remains editable after that save succeeds', async () => {
    setBrainRuntime(true);
    const endpoint = serveDeviceSkills();
    const { handle } = createDeviceSkillsApi({ home });
    const fromHome = async (request: Request) =>
      (await handle(request)) ?? new Response(null, { status: 404 });
    const { promise: saveGate, resolve: finishSave } = Promise.withResolvers<void>();
    endpoint.answerLocal('device.skills.files.get', fromHome);
    endpoint.answerLocal('device.skills.files.replace', async (request) => {
      await saveGate;
      return fromHome(request);
    });
    const { container } = renderWithI18n(
      <SkillFileViewer scope="global" name="pdf" path="SKILL.md" />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(editorText(container)).toBe(SKILL_MD));

    await typeAtEnd(container, 'First edit.\n');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await typeAtEnd(container, 'Second edit.\n');
    finishSave();

    await waitFor(() => expect(onDisk('SKILL.md')).toBe(`${SKILL_MD}First edit.\n`));
    await waitFor(() =>
      expect(editorText(container)).toBe(`${SKILL_MD}First edit.\nSecond edit.\n`),
    );
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false);
  });

  test('saving after the file changed outside in the same place keeps both versions and says so', async () => {
    reachThisComputer();
    const { container } = renderWithI18n(
      <SkillFileViewer scope="global" name="pdf" path="SKILL.md" />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(editorText(container)).toBe(SKILL_MD));
    await typeAtEnd(container, 'Typed here.\n');
    const outside = `${SKILL_MD}Changed outside.\n`;
    writeOutside(outside);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect((await screen.findByRole('alert')).textContent).toBe(CHANGED_SINCE_OPENED);
    expect(onDisk('SKILL.md')).toBe(outside);
    expect(editorText(container)).toBe(`${SKILL_MD}Typed here.\n`);
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);
    expect(fileRequests()).not.toContain(FILE_SAVE);
    expect(toastError).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Discard edits and reload' }));
    await waitFor(() => expect(editorText(container)).toBe(outside));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('an open file with no unsaved edits shows a change made outside when the window is returned to', async () => {
    reachThisComputer();
    renderWithI18n(<SkillFileViewer scope="global" name="pdf" path="SKILL.md" />);
    await screen.findByRole('heading', { name: 'PDF' });
    writeOutside(`${SKILL_MD}\n## Added outside\n`);
    returnToWindow();
    expect(await screen.findByRole('heading', { name: 'Added outside' })).toBeDefined();
    expect(fileRequests().length).toBeGreaterThan(1);
  });

  test('the source view of an unedited file reloads a change made outside', async () => {
    reachThisComputer();
    const { container } = renderWithI18n(
      <SkillFileViewer scope="global" name="pdf" path="SKILL.md" />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(editorText(container)).toBe(SKILL_MD));
    writeOutside(`${SKILL_MD}Changed outside.\n`);
    await waitFor(() => expect(editorText(container)).toBe(`${SKILL_MD}Changed outside.\n`), {
      timeout: 5_000,
    });
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);
  });

  test('a change made outside never replaces unsaved edits', async () => {
    reachThisComputer();
    const { container } = renderWithI18n(
      <SkillFileViewer scope="global" name="pdf" path="SKILL.md" />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(editorText(container)).toBe(SKILL_MD));
    await typeAtEnd(container, 'Draft line.\n');
    const readsBeforeTheChange = fileRequests().length;
    writeOutside(`${SKILL_MD}Changed outside.\n`);
    returnToWindow();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(fileRequests()).toHaveLength(readsBeforeTheChange);
    expect(editorText(container)).toBe(`${SKILL_MD}Draft line.\n`);
  });

  test('a file that can no longer be read says so in a status region shown before, and reopening it tries again', async () => {
    reachThisComputer();
    renderWithI18n(<SkillFileViewer scope="global" name="pdf" path="references/guide.md" />);
    await screen.findByRole('heading', { name: 'Guide' });
    expect(screen.queryByText(/no longer show here/)).toBeNull();
    const regionsBeforeTheStop = screen.queryAllByRole('status');
    rmSync(join(home, '.claude/skills/pdf/references/guide.md'));
    returnToWindow();
    const stopped = await screen.findByText(
      'Changes made outside OpenKnowledge no longer show here. Reopen the file to try again.',
    );
    expect(regionsBeforeTheStop).toContain(stopped.closest('[role="status"]'));

    cleanup();
    writeFileSync(join(home, '.claude/skills/pdf/references/guide.md'), '# Guide again\n');
    renderWithI18n(<SkillFileViewer scope="global" name="pdf" path="references/guide.md" />);
    await screen.findByRole('heading', { name: 'Guide again' });
    writeFileSync(join(home, '.claude/skills/pdf/references/guide.md'), '# Guide, outside\n');
    returnToWindow();
    expect(await screen.findByRole('heading', { name: 'Guide, outside' })).toBeDefined();
    expect(screen.queryByText(/no longer show here/)).toBeNull();
  });
});

test('a cloud project in a plain browser keeps global skill files read-only', async () => {
  setBrainRuntime(true);
  hideDeviceSkills();
  const { container } = renderWithI18n(
    <SkillFileViewer scope="global" name="pdf" path="scripts/run.sh" />,
  );
  await waitFor(() => expect(container.textContent).toContain('Read-only file in the pdf skill'));
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
});

test('unsaved machine file drafts survive switching between file targets', async () => {
  reachThisComputer();
  const { container } = renderWithI18n(<FileTabs />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  await waitFor(() => expect(editorText(container)).toBe(SKILL_MD));
  await typeAtEnd(container, 'Unsaved skill edit.\n');
  fireEvent.click(screen.getByRole('button', { name: 'Guide file' }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  await waitFor(() => expect(editorText(container)).toBe(GUIDE_MD));
  await typeAtEnd(container, 'Unsaved guide edit.\n');
  fireEvent.click(screen.getByRole('button', { name: 'Skill file' }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  await waitFor(() => expect(editorText(container)).toBe(`${SKILL_MD}Unsaved skill edit.\n`));
  expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false);
  fireEvent.click(screen.getByRole('button', { name: 'Guide file' }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  await waitFor(() => expect(editorText(container)).toBe(`${GUIDE_MD}Unsaved guide edit.\n`));

  const outside = `${SKILL_MD}Changed outside.\n`;
  writeOutside(outside);
  fireEvent.click(screen.getByRole('button', { name: 'Skill file' }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  await waitFor(() => expect(editorText(container)).toBe(`${SKILL_MD}Unsaved skill edit.\n`));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect((await screen.findByRole('alert')).textContent).toBe(CHANGED_SINCE_OPENED);
  expect(onDisk('SKILL.md')).toBe(outside);
  expect(editorText(container)).toBe(`${SKILL_MD}Unsaved skill edit.\n`);
});

test('Enter at the end of a recipe line of a skill Makefile whose other indented lines use spaces saves the new line indented with a tab', async () => {
  reachThisComputer();
  const makefile = 'SRC = a \\\n    b \\\n    c\nall:\n\techo first\n';
  mkdirSync(join(home, '.claude/skills/pdf/scripts'), { recursive: true });
  writeFileSync(join(home, '.claude/skills/pdf/scripts/Makefile'), makefile);
  const { container } = renderWithI18n(
    <SkillFileViewer scope="global" name="pdf" path="scripts/Makefile" />,
  );
  await waitFor(() => expect(editorText(container)).toBe(makefile));
  const editor = container.querySelector<HTMLElement>('.cm-editor');
  const view = editor ? EditorView.findFromDOM(editor) : null;
  if (!view) throw new Error('no editor view');
  const caret = view.state.doc.line(5).to;
  act(() => view.dispatch({ selection: { anchor: caret } }));

  const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  act(() => expect(runScopeHandlers(view, enter, 'editor')).toBe(true));
  const head = view.state.selection.main.head;
  act(() => view.dispatch({ changes: { from: head, insert: 'echo second' } }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));

  await waitFor(() =>
    expect(JSON.stringify(onDisk('scripts/Makefile'))).toBe(
      JSON.stringify('SRC = a \\\n    b \\\n    c\nall:\n\techo first\n\techo second\n'),
    ),
  );
});

test('Enter on an indented frontmatter line of a SKILL.md whose code mostly uses tabs saves spaces', async () => {
  reachThisComputer();
  const skill =
    '---\nname: pdf\ndescription: Fill PDFs.\nmetadata:\n    owner: me\n---\n# PDF\n\n```go\nfunc main() {\n\ta()\n\tb()\n\tc()\n}\n```\n';
  writeFileSync(join(home, '.claude/skills/pdf/SKILL.md'), skill);
  const { container } = renderWithI18n(
    <SkillFileViewer scope="global" name="pdf" path="SKILL.md" />,
  );
  await screen.findByRole('heading', { name: 'PDF' });
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  await waitFor(() => expect(editorText(container)).toBe(skill));
  const editor = container.querySelector<HTMLElement>('.cm-editor');
  const view = editor ? EditorView.findFromDOM(editor) : null;
  if (!view) throw new Error('no editor view');
  const caret = view.state.doc.line(5).to;
  act(() => view.dispatch({ selection: { anchor: caret } }));

  const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  act(() => expect(runScopeHandlers(view, enter, 'editor')).toBe(true));
  const head = view.state.selection.main.head;
  act(() => view.dispatch({ changes: { from: head, insert: 'team: docs' } }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));

  await waitFor(() =>
    expect(JSON.stringify(onDisk('SKILL.md'))).toBe(
      JSON.stringify(skill.replace('    owner: me\n', '    owner: me\n    team: docs\n')),
    ),
  );
});

test('a refresh check that gets no answer gives up at its deadline, and failed checks back off until one succeeds', async () => {
  setBrainRuntime(true);
  const endpoint = serveDeviceSkills();
  const unchanged = { path: 'SKILL.md', text: SKILL_MD, etag: '"sha256-r1"' };
  const answers: Array<'hang' | 500 | 'unchanged'> = ['hang', 500, 500, 500, 500, 'unchanged'];
  let checks = -1;
  endpoint.answerLocal('device.skills.files.get', () => {
    checks += 1;
    const answer = checks === 0 ? 'unchanged' : (answers.shift() ?? 'unchanged');
    if (answer === 'unchanged') return unchanged;
    if (answer === 'hang') return new Promise<Response>(() => {});
    const failed = publicApiErrorEnvelope('INTERNAL_SERVER_ERROR', 'Injected failure.');
    return new Response(failed.body, { status: failed.status, headers: failed.headers });
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    renderWithI18n(<SkillFileViewer scope="global" name="pdf" path="SKILL.md" />);
    const loadDeadline = performance.now() + 10_000;
    while (screen.queryByRole('heading', { name: 'PDF' }) === null) {
      if (performance.now() > loadDeadline) throw new Error('the file never loaded');
      await act(async () => {
        await new Promise((resolve) => setImmediate(resolve));
      });
    }
    const checksAfter = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
      return checks;
    };

    expect(await checksAfter(1_999)).toBe(0);
    expect(await checksAfter(1)).toBe(1);
    expect(await checksAfter(9_999)).toBe(1);
    expect(await checksAfter(1)).toBe(1);
    expect(await checksAfter(3_999)).toBe(1);
    expect(await checksAfter(1)).toBe(2);
    expect(await checksAfter(7_999)).toBe(2);
    expect(await checksAfter(1)).toBe(3);
    expect(await checksAfter(15_999)).toBe(3);
    expect(await checksAfter(1)).toBe(4);
    expect(await checksAfter(29_999)).toBe(4);
    expect(await checksAfter(1)).toBe(5);
    expect(await checksAfter(29_999)).toBe(5);
    expect(await checksAfter(1)).toBe(6);
    expect(await checksAfter(1_999)).toBe(6);
    expect(await checksAfter(1)).toBe(7);
    expect(screen.queryByText(/no longer show here/)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test('an unsaved edit survives the text view rebuilding', async () => {
  const onChange = vi.fn();
  const loadText = async () => ({ ok: true as const, text: 'one\n' });
  const { container, rerender } = renderWithI18n(
    <TextViewer fileName="a.md" extension="md" loadText={loadText} onChange={onChange} />,
  );
  await waitFor(() => expect(editorText(container)).toBe('one\n'));
  await typeAtEnd(container, 'two\n');
  expect(onChange).toHaveBeenLastCalledWith('one\ntwo\n');
  rerender(<TextViewer fileName="a.md" extension="txt" loadText={loadText} onChange={onChange} />);
  await waitFor(() =>
    expect(container.querySelector('[data-text-viewer-extension="txt"] .cm-editor')).not.toBeNull(),
  );
  expect(editorText(container)).toBe('one\ntwo\n');
});
