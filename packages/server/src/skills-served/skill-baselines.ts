import { getLogger } from '../runtime-logger.ts';
import type { SkillBaselineHistory } from '../storage/providers.ts';
import { readBrainSkillTree, type SkillVersionFile } from './skill-tree.ts';
import {
  type SkillBaselineRead,
  type SkillBaselineRecorder,
  skillDocumentPath,
} from './studio-writes.ts';

type SkillBaselineRefusal = Extract<
  Awaited<ReturnType<SkillBaselineRecorder>>,
  { readonly ok: false }
>['reason'];

const BYTE_ORDER_MARK = '﻿';

function withoutByteOrderMark(text: string): string {
  return text.startsWith(BYTE_ORDER_MARK) ? text.slice(BYTE_ORDER_MARK.length) : text;
}

export function skillManifestMatches(files: readonly SkillVersionFile[], text: string): boolean {
  const manifest = files.find((file) => file.path === 'SKILL.md');
  if (manifest === undefined) return false;
  const decoded = new TextDecoder('utf-8', { ignoreBOM: true }).decode(manifest.bytes);
  return withoutByteOrderMark(decoded) === withoutByteOrderMark(text);
}

export function createSkillBaselineRecorder(options: {
  readonly store: Pick<SkillBaselineHistory, 'recordArtifactVersion'>;
  readonly settle: () => Promise<boolean>;
}): SkillBaselineRecorder {
  const log = getLogger('skill-history');
  return async ({ store, name, folder, trigger, createdBy, onBehalfOf }) => {
    const refuse = (reason: SkillBaselineRefusal, err?: unknown) => {
      log.warn(
        { folder, trigger, reason, ...(err === undefined ? {} : { err }) },
        'A skill baseline was not recorded, so the skill cannot be reverted to this version',
      );
      return { ok: false, reason } as const;
    };
    try {
      if (!(await options.settle())) return refuse('unsettled');
      const tree = await readBrainSkillTree(store.catalog, name);
      if (tree === undefined || tree.folder !== folder) return refuse('skill-not-found');
      const head = await store.readStoredHead(skillDocumentPath(folder, 'SKILL.md'));
      if (!head.ok || !skillManifestMatches(tree.files, head.content))
        return refuse('inconsistent');
      const recorded = await options.store.recordArtifactVersion({
        subjectKey: `skill-baseline:${folder}`,
        path: folder,
        createdBy,
        ...(onBehalfOf === undefined ? {} : { onBehalfOf }),
        files: tree.files,
      });
      if (!recorded.ok) return refuse(recorded.reason);
      return { ok: true, baselineRef: recorded.version, recorded: recorded.recorded };
    } catch (error) {
      return refuse('storage-failed', error);
    }
  };
}

export async function readSkillBaseline(
  history: Pick<SkillBaselineHistory, 'readArtifactVersionById'>,
  request: { readonly baselineRef: string },
): Promise<SkillBaselineRead> {
  const read = await history.readArtifactVersionById({ version: request.baselineRef });
  const manifest = read?.files.find((file) => file.path === 'SKILL.md');
  if (read === undefined || manifest === undefined) return { ok: false };
  return {
    ok: true,
    skillMd: new TextDecoder('utf-8', { ignoreBOM: true }).decode(manifest.bytes),
    files: read.files,
  };
}
