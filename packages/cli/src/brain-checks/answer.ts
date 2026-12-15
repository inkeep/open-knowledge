import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import {
  type BrainConversionStatus,
  backfillLocalBrainMetadata,
  checkLocalBrainFolder,
  listLocalBrainRecords,
  localBrainCheck,
  localBrainNameCandidates,
  lookupFolderOwner,
  lookupLocalBrain,
  NewerBrainLocatorError,
  readBrainConversion,
} from '@inkeep/openknowledge-local-brain';
import { startingPlaceAt } from '../mcp/brain/starting-place.ts';
import { prepareBrainFolder, undoBrainFolder } from './brain-folder-preparation.ts';
import { firstImportStatus } from './first-import.ts';
import {
  AskedSchema,
  type BrainAnswer,
  type BrainQuestion,
  type BrainQuestionKind,
  type FolderPlace,
} from './questions.ts';

const MISSING_FOLDER_CODES = new Set(['ENOENT', 'ENOTDIR']);

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function folderPlace(folder: string): FolderPlace {
  try {
    const brainRoot = realpathSync.native(folder);
    return { kind: 'found', projectRoot: brainRoot, lockDir: brainLockDir(brainRoot, 'folder') };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return {
      kind: 'failed',
      missing: typeof code === 'string' && MISSING_FOLDER_CODES.has(code),
      detail: errorDetail(error),
    };
  }
}

async function conversionAt(
  folder: string,
  stateRoot: string,
): Promise<BrainConversionStatus | null> {
  try {
    return await readBrainConversion(folder, { stateRoot });
  } catch (error) {
    if (error instanceof NewerBrainLocatorError) return null;
    throw error;
  }
}

async function withRefusal<T>(
  run: (reported: (message: string) => void) => T | Promise<T>,
): Promise<{ readonly value: T; readonly bindingRefusal?: string }> {
  let bindingRefusal: string | undefined;
  const value = await run((message) => {
    bindingRefusal = message;
  });
  return bindingRefusal === undefined ? { value } : { value, bindingRefusal };
}

type Answering = {
  readonly [Kind in BrainQuestionKind]: (
    question: Extract<BrainQuestion, { readonly kind: Kind }>,
  ) => BrainAnswer<Kind> | Promise<BrainAnswer<Kind>>;
};

const ANSWERING: Answering = {
  records: ({ discovery }) =>
    withRefusal((reported) =>
      listLocalBrainRecords({
        ...discovery,
        whenDatabaseBusy: 'answer-at-once',
        onNativeBindingError: reported,
      }),
    ).then(({ value: records, ...refusal }) => ({ records, ...refusal })),
  entry: ({ discovery, name }) => {
    const found = localBrainCheck(name, { ...discovery, whenDatabaseBusy: 'answer-after-wait' });
    if (found === undefined) return { checked: null };
    const { entry, binding } = found;
    const importing =
      (entry.kind === 'imported' && entry.opening === true) ||
      (entry.kind === 'unavailable' && entry.reason === 'import-incomplete');
    const checked = importing
      ? { entry, firstImport: firstImportStatus(entry.directory) }
      : { entry };
    return binding === undefined ? { checked } : { checked, binding };
  },
  lookup: ({ discovery, brainId }) => lookupLocalBrain(brainId, discovery),
  folder: async ({ discovery, brainId }) => {
    const folder = checkLocalBrainFolder(brainId, discovery);
    switch (folder.kind) {
      case 'no-folder':
        return folder;
      case 'present':
        return {
          ...folder,
          place: folderPlace(folder.contentRoot),
          conversion: await conversionAt(folder.contentRoot, discovery.stateRoot),
        };
      default:
        return {
          ...folder,
          conversion: await conversionAt(folder.contentRoot, discovery.stateRoot),
        };
    }
  },
  place: async ({ folder, discovery }) => {
    const place = folderPlace(folder);
    if (place.kind === 'failed') return place;
    const owner = await lookupFolderOwner(place.projectRoot, discovery);
    return owner.kind === 'local-brain' && owner.folder === owner.asked
      ? { ...place, brainId: owner.projectId }
      : place;
  },
  'real-path': ({ path }) => {
    try {
      return { path: realpathSync.native(resolve(path)) };
    } catch {
      return { path: null };
    }
  },
  'name-candidates': ({ discovery }) =>
    withRefusal((reported) =>
      localBrainNameCandidates({ ...discovery, onNativeBindingError: reported }),
    ).then(({ value: candidates, ...refusal }) => ({ candidates, ...refusal })),
  'name-brains': ({ discovery, checked }) =>
    withRefusal((reported) =>
      backfillLocalBrainMetadata({ ...discovery, onNativeBindingError: reported, checked }),
    ).then(({ value: result, ...refusal }) => ({ result, ...refusal })),
  'starting-place': ({ cwd, stateRoot }) => startingPlaceAt(cwd, stateRoot),
  'prepare-folder': ({ folder, source, discovery }) =>
    prepareBrainFolder(
      { folder, source },
      { lookupOwner: (at) => lookupFolderOwner(at, discovery) },
    ),
  'undo-folder': ({ folder, made }) => undoBrainFolder(folder, made),
};

export function answerBrainQuestion(question: BrainQuestion): unknown {
  const answer = ANSWERING[question.kind] as (asked: BrainQuestion) => unknown;
  return answer(question);
}

export interface BrainCheckParent {
  send(message: unknown): unknown;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'disconnect', listener: () => void): unknown;
}

export function serveBrainQuestions(
  parent: BrainCheckParent,
  answer: (question: BrainQuestion) => unknown = answerBrainQuestion,
  exit: (code: number) => void = (code) => process.exit(code),
): void {
  parent.on('disconnect', () => exit(0));
  parent.on('message', (message) => {
    const asked = AskedSchema.safeParse(message);
    if (!asked.success) return;
    const { id, question } = asked.data;
    void Promise.resolve()
      .then(() => answer(question))
      .then(
        (value) => parent.send({ id, answer: value }),
        () => parent.send({ id, failed: true }),
      );
  });
}

export function runBrainCheckHelper(
  answer: (question: BrainQuestion) => unknown = answerBrainQuestion,
): void {
  if (typeof process.send !== 'function') {
    process.stderr.write('This command is started only by OpenKnowledge itself.\n');
    process.exitCode = 1;
    return;
  }
  const send = process.send.bind(process);
  serveBrainQuestions(
    {
      send: (message) => send(message),
      on: (event: 'message' | 'disconnect', listener: (message?: unknown) => void) =>
        process.on(event, listener),
    },
    answer,
  );
}
