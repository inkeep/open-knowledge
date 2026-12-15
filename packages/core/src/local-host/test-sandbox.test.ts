import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { openKnowledgeUserHomeDir } from '../constants/openknowledge-user-home.ts';
import {
  isInsideLocalHostSandbox,
  LOCAL_HOST_SANDBOX_MARKER,
  localStateRoot,
  localStateRootFor,
  sandboxedTestStateRoot,
} from './test-sandbox.ts';

const created: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'ok-test-sandbox-'));
  created.push(directory);
  return directory;
}

function directoryAt(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

function mark(directory: string): void {
  writeFileSync(join(directory, LOCAL_HOST_SANDBOX_MARKER), '');
}

let sandbox: string;
let stateRoot: string;
let folder: string;

beforeEach(() => {
  sandbox = temporaryDirectory();
  mark(sandbox);
  stateRoot = directoryAt(join(sandbox, 'state'));
  folder = directoryAt(join(sandbox, 'notes'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of created.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('isInsideLocalHostSandbox', () => {
  test('a state root and a folder under one marked directory are a sandbox', () => {
    expect(isInsideLocalHostSandbox(stateRoot, folder)).toBe(true);
  });

  test('a folder outside the marked directory is not', () => {
    const outside = temporaryDirectory();
    expect(isInsideLocalHostSandbox(stateRoot, outside)).toBe(false);
  });

  test('a marker below the folder does not cover a folder in an unmarked sibling', () => {
    const base = temporaryDirectory();
    const marked = directoryAt(join(base, 'marked'));
    mark(marked);
    const sibling = directoryAt(join(base, 'notes'));
    expect(isInsideLocalHostSandbox(join(marked, 'state'), sibling)).toBe(false);
  });

  test('every ancestor of the state root is checked, not only the nearest marked one', () => {
    const inner = directoryAt(join(sandbox, 'inner'));
    mark(inner);
    expect(isInsideLocalHostSandbox(join(inner, 'state'), folder)).toBe(true);
  });

  test('a marker that is a directory or a symlink does not count', () => {
    const base = temporaryDirectory();
    const notes = directoryAt(join(base, 'notes'));
    mkdirSync(join(base, LOCAL_HOST_SANDBOX_MARKER));
    expect(isInsideLocalHostSandbox(join(base, 'state'), notes)).toBe(false);

    const linked = temporaryDirectory();
    const linkedNotes = directoryAt(join(linked, 'notes'));
    symlinkSync(join(sandbox, LOCAL_HOST_SANDBOX_MARKER), join(linked, LOCAL_HOST_SANDBOX_MARKER));
    expect(isInsideLocalHostSandbox(join(linked, 'state'), linkedNotes)).toBe(false);
  });

  test('a symlinked folder path that resolves into the sandbox counts', () => {
    const link = join(temporaryDirectory(), 'notes-link');
    symlinkSync(folder, link);
    expect(isInsideLocalHostSandbox(stateRoot, link)).toBe(true);
  });

  test.skipIf(!existsSync(tmpdir().toUpperCase()))(
    'a folder whose path spells the sandbox in another letter case counts on a disk that ignores case',
    () => {
      const respelled = join(dirname(sandbox), basename(sandbox).toUpperCase(), 'notes');
      expect(isInsideLocalHostSandbox(stateRoot, respelled)).toBe(true);
    },
  );

  test('a state root that does not exist yet counts when its existing ancestor is marked', () => {
    expect(isInsideLocalHostSandbox(join(sandbox, 'not', 'yet', 'created'), folder)).toBe(true);
  });

  test('a missing folder is never inside', () => {
    expect(isInsideLocalHostSandbox(stateRoot, join(sandbox, 'missing'))).toBe(false);
  });

  test('the user-home state root never qualifies, whatever markers exist', () => {
    const home = temporaryDirectory();
    mark(home);
    vi.stubEnv('HOME', home);
    const userState = directoryAt(openKnowledgeUserHomeDir());
    mark(userState);
    const notes = directoryAt(join(home, 'notes'));
    expect(isInsideLocalHostSandbox(userState, notes)).toBe(false);

    const ignored = vi.fn();
    expect(sandboxedTestStateRoot({ OK_TEST_STATE_ROOT: userState }, ignored)).toBeUndefined();
    expect(ignored).toHaveBeenCalledOnce();
  });
});

describe('sandboxedTestStateRoot', () => {
  test('unset or empty is silently absent', () => {
    const ignored = vi.fn();
    expect(sandboxedTestStateRoot({}, ignored)).toBeUndefined();
    expect(sandboxedTestStateRoot({ OK_TEST_STATE_ROOT: '' }, ignored)).toBeUndefined();
    expect(ignored).not.toHaveBeenCalled();
  });

  test('a state root inside a sandbox is returned resolved', () => {
    const ignored = vi.fn();
    const notYetCreated = join(sandbox, 'later');
    expect(sandboxedTestStateRoot({ OK_TEST_STATE_ROOT: notYetCreated }, ignored)).toBe(
      resolve(notYetCreated),
    );
    expect(ignored).not.toHaveBeenCalled();
  });

  test('a state root outside any sandbox is ignored with a message naming the variable and value', () => {
    const outside = temporaryDirectory();
    const ignored = vi.fn();
    expect(sandboxedTestStateRoot({ OK_TEST_STATE_ROOT: outside }, ignored)).toBeUndefined();
    expect(ignored).toHaveBeenCalledWith(expect.stringContaining(`OK_TEST_STATE_ROOT=${outside}`));
  });
});

describe('localStateRoot', () => {
  test('a sandboxed test state root is used, and anything else is the user-home state root', () => {
    const ignored = vi.fn();
    const outside = temporaryDirectory();
    expect(localStateRoot({}, ignored)).toBe(openKnowledgeUserHomeDir());
    expect(localStateRoot({ OK_TEST_STATE_ROOT: stateRoot }, ignored)).toBe(resolve(stateRoot));
    expect(ignored).not.toHaveBeenCalled();
    expect(localStateRoot({ OK_TEST_STATE_ROOT: outside }, ignored)).toBe(
      openKnowledgeUserHomeDir(),
    );
    expect(ignored).toHaveBeenCalledWith(expect.stringContaining(`OK_TEST_STATE_ROOT=${outside}`));
  });
});

describe('localStateRootFor', () => {
  test('unset or empty is the user-home state root, silently', () => {
    const ignored = vi.fn();
    expect(localStateRootFor(folder, {}, ignored)).toBe(openKnowledgeUserHomeDir());
    expect(localStateRootFor(folder, { OK_TEST_STATE_ROOT: '' }, ignored)).toBe(
      openKnowledgeUserHomeDir(),
    );
    expect(ignored).not.toHaveBeenCalled();
  });

  test('a state root sharing a sandbox with the folder is used', () => {
    const ignored = vi.fn();
    expect(localStateRootFor(folder, { OK_TEST_STATE_ROOT: stateRoot }, ignored)).toBe(
      resolve(stateRoot),
    );
    expect(ignored).not.toHaveBeenCalled();
  });

  test('a folder outside the sandbox falls back to the user home with a message naming the variable, value and folder', () => {
    const outside = temporaryDirectory();
    const ignored = vi.fn();
    expect(localStateRootFor(outside, { OK_TEST_STATE_ROOT: stateRoot }, ignored)).toBe(
      openKnowledgeUserHomeDir(),
    );
    expect(ignored).toHaveBeenCalledOnce();
    const [message] = ignored.mock.calls[0] ?? [];
    expect(message).toContain(`OK_TEST_STATE_ROOT=${stateRoot}`);
    expect(message).toContain(outside);
  });
});
