import type { SkillDiscover, SkillPreview } from '@inkeep/openknowledge-core';
import { BrainOperationError } from '../brain-operation-error.ts';
import type { RecordedFolderUpdate } from '../skill-reimport-plan.ts';

export const UNNAMED_SOURCE_SKILL = '';

export function namedSkillMissing(
  requested: string,
  available: readonly string[] | undefined,
  form: 'import' | 'preview' = 'import',
): BrainOperationError {
  return new BrainOperationError({
    status: 404,
    type: 'urn:openknowledge:error:not-found',
    title: 'Named skill not in source.',
    ...(available === undefined || requested === UNNAMED_SOURCE_SKILL
      ? {}
      : {
          options: {
            detail: `${form === 'import' ? '--skill ' : ''}"${requested}" not among: ${available.join(', ')}.`,
          },
        }),
  });
}

export interface SourceSkill {
  readonly name: string;
  readonly description: string;
  readonly skillMd: string;
  readonly body: string;
  readonly pack?: string;
  readonly files: readonly { readonly path: string; readonly bytes: Uint8Array }[];
  readonly contentHash: string;
  readonly upstreamSkill: string;
  readonly subpath?: string;
  readonly folder?: RecordedFolderUpdate;
}

export type SourceSkillResult =
  | { readonly kind: 'skill'; readonly skill: SourceSkill }
  | {
      readonly kind: 'not-found';
      readonly name?: string;
      readonly available?: readonly string[];
    }
  | { readonly kind: 'failed'; readonly error: unknown };

export interface AcquiredSourceSkills {
  readonly ref?: string;
  readonly publisher?: string;
  readonly results: ReadonlyMap<string, SourceSkillResult>;
}

export interface SourceSkillWanted {
  readonly name: string;
  readonly recordedSkill?: string;
  readonly recordedFolder?: string;
}

export interface LocalSkillSources {
  readonly acquire: (source: string, requested: readonly string[]) => Promise<AcquiredSourceSkills>;
  readonly update: (
    source: string,
    wanted: readonly SourceSkillWanted[],
  ) => Promise<AcquiredSourceSkills>;
  readonly discover: (source: string) => Promise<SkillDiscover['skills']>;
  readonly preview: (source: string, name: string | undefined) => Promise<SkillPreview>;
}

export interface LocalSkillImports {
  readonly sources: LocalSkillSources;
}
