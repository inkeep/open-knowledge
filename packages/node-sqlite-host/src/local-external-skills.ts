import { readFile } from 'node:fs/promises';
import type { HostOwnedDocuments } from '@inkeep/openknowledge-server/brain-runtime';
import {
  createExternalSkillDocuments,
  type ExternalSkillDocumentsOptions,
} from '@inkeep/openknowledge-server/external-skill-documents';
import { startPolledPathWatcher } from '@inkeep/openknowledge-server/polled-path-watcher';
import type * as Y from 'yjs';

type StopWatching = () => Promise<void>;
type Hooks = HostOwnedDocuments['extension'];

export interface LocalExternalSkillDocumentsOptions extends ExternalSkillDocumentsOptions {
  readonly startWatcher?: typeof startPolledPathWatcher;
}

export interface LocalExternalSkillDocuments extends HostOwnedDocuments {
  close(): Promise<void>;
}

interface OpenSkill {
  readonly document: Y.Doc;
  refreshing: Promise<void> | undefined;
  again: boolean;
}

const missing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

export function createLocalExternalSkillDocuments(
  options: LocalExternalSkillDocumentsOptions,
): LocalExternalSkillDocuments {
  const inner = createExternalSkillDocuments(options);
  const startWatcher = options.startWatcher ?? startPolledPathWatcher;
  const open = new Map<string, OpenSkill>();
  let namesByPath = new Map<string, readonly string[]>();
  let watcher: Promise<StopWatching | undefined> | undefined;
  let closed = false;

  const refresh = async (documentName: string, skill: OpenSkill): Promise<void> => {
    if (skill.document.isDestroyed) return;
    const file = inner.skillFile(documentName);
    if (file === null) return;
    let raw: string;
    try {
      raw = await readFile(file, 'utf-8');
    } catch (error) {
      if (missing(error)) return;
      throw error;
    }
    if (skill.document.isDestroyed || open.get(documentName) !== skill) return;
    const outcome = await inner.takeOutsideChange(skill.document, documentName, raw);
    options.log.debug(
      { documentName, outcome },
      'An open skill file was checked for outside changes',
    );
  };

  const run = async (documentName: string, skill: OpenSkill): Promise<void> => {
    do {
      skill.again = false;
      try {
        await refresh(documentName, skill);
      } catch (error) {
        options.log.warn(
          { err: error, documentName, event: 'external-skill-refresh-failed' },
          'An outside change to an open skill could not be taken in; the next save compares it',
        );
      }
    } while (skill.again && !closed && open.get(documentName) === skill);
    skill.refreshing = undefined;
  };

  const schedule = (documentName: string): void => {
    const skill = open.get(documentName);
    if (skill === undefined) return;
    if (skill.refreshing !== undefined) {
      skill.again = true;
      return;
    }
    skill.refreshing = run(documentName, skill);
  };

  const listPaths = async (): Promise<string[]> => {
    const next = new Map<string, readonly string[]>();
    for (const documentName of open.keys()) {
      const file = inner.skillFile(documentName);
      if (file !== null) next.set(file, [...(next.get(file) ?? []), documentName]);
    }
    namesByPath = next;
    return [...next.keys()];
  };

  const watch = (): Promise<StopWatching | undefined> => {
    watcher ??= startWatcher({
      listPaths,
      onEvent: (event, file) => {
        if (event === 'unlink') return;
        for (const documentName of namesByPath.get(file) ?? []) schedule(documentName);
      },
      onError: (error) =>
        options.log.warn(
          { err: error, event: 'external-skill-watch-failed' },
          'An open skill file could not be checked for outside changes',
        ),
    }).catch((error: unknown) => {
      options.log.warn(
        { err: error, event: 'external-skill-watch-failed' },
        'Open skill files are not watched, so outside changes show at the next save',
      );
      watcher = undefined;
      return undefined;
    });
    return watcher;
  };

  const stopWatching = async (): Promise<void> => {
    const stopping = watcher;
    watcher = undefined;
    await (await stopping)?.();
  };

  const onLoadDocument: Hooks['onLoadDocument'] = async (payload) => {
    const replaced = open.get(payload.documentName);
    if (replaced !== undefined) {
      open.delete(payload.documentName);
      await replaced.refreshing;
    }
    await inner.extension.onLoadDocument?.(payload);
    const { document, documentName } = payload;
    if (closed || !inner.owns(documentName)) return;
    const skill: OpenSkill = { document, refreshing: undefined, again: false };
    open.set(documentName, skill);
    void watch().then((stop) => {
      if (stop !== undefined && open.get(documentName) === skill) schedule(documentName);
    });
  };

  const afterUnloadDocument: Hooks['afterUnloadDocument'] = async (payload) => {
    const skill = open.get(payload.documentName);
    if (skill !== undefined && !skill.document.isDestroyed) return;
    if (skill !== undefined) {
      open.delete(payload.documentName);
      await skill.refreshing;
    }
    await inner.extension.afterUnloadDocument?.(payload);
    if (open.size === 0) await stopWatching();
  };

  return {
    owns: inner.owns,
    extension: { ...inner.extension, onLoadDocument, afterUnloadDocument },
    async close() {
      closed = true;
      const skills = [...open.values()];
      open.clear();
      await stopWatching();
      await Promise.allSettled(skills.map((skill) => skill.refreshing));
    },
  };
}
