import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  AGENTS_SKILLS_ROOT,
  SKILL_IMPORT_MAX_BUNDLE_FILES,
  SKILL_IMPORT_MAX_FILE_BYTES,
  SKILL_IMPORT_MAX_TOTAL_BYTES,
  type SkillImportSuccessSchema,
} from '@inkeep/openknowledge-core';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import {
  acquiredBundleTooLarge,
  findByContentHash,
  inspectPluginSource,
  packMarkerOf,
  parseSkillDir,
  SKILLS_LOCK_REL,
  upsertLockEntry,
} from '@inkeep/openknowledge-core/skills-catalog';
import type { z } from 'zod';
import { keepUpstreamSkillMd, keysNotKeptWarning } from '../content/skill-content.ts';
import {
  applySkillBundleFileWrite,
  applySkillDelete,
  applySkillWrite,
  skillFilesOutsideBoundary,
} from '../content/skills-write.ts';
import type { extractActorIdentity } from '../extract-actor-identity.ts';
import { resolveSkillPlacementPath } from '../skill-placements-store.ts';
import { mutateSkillsLock, readSkillsLockFile } from '../skills-lock-store.ts';
import { sanitizeFilename } from '../storage/asset-naming-policy.ts';

type ActorIdentity = ReturnType<typeof extractActorIdentity>;

export const SKILL_IMPORT_WRITE_LIMITS = {
  maxFileBytes: SKILL_IMPORT_MAX_FILE_BYTES,
  maxFiles: SKILL_IMPORT_MAX_BUNDLE_FILES,
} as const;

export function importedBundleLimitError(
  acquired: NonNullable<ReturnType<typeof parseSkillDir>>,
): string | null {
  if (acquired.files.length > SKILL_IMPORT_MAX_BUNDLE_FILES) {
    return `Skill has ${acquired.files.length} dependent files; the import cap is ${SKILL_IMPORT_MAX_BUNDLE_FILES}.`;
  }
  let totalBytes = Buffer.byteLength(acquired.skillMd);
  for (const file of acquired.files) {
    const bytes = file.bytes?.byteLength ?? Buffer.byteLength(file.content ?? '');
    if (bytes > SKILL_IMPORT_MAX_FILE_BYTES) {
      return `${file.relPath} is ${bytes} bytes; the import per-file cap is ${SKILL_IMPORT_MAX_FILE_BYTES}.`;
    }
    totalBytes += bytes;
  }
  return totalBytes > SKILL_IMPORT_MAX_TOTAL_BYTES
    ? `Skill is ${totalBytes} bytes; the import bundle cap is ${SKILL_IMPORT_MAX_TOTAL_BYTES}.`
    : null;
}

export type SkillImportOutcome =
  | { ok: true; body: z.input<typeof SkillImportSuccessSchema> }
  | {
      ok: false;
      status: 400 | 409 | 422 | 500;
      urn:
        | 'urn:openknowledge:error:invalid-request'
        | 'urn:openknowledge:error:doc-already-exists'
        | 'urn:openknowledge:error:internal';
      title: string;
      detail?: string;
      cause?: unknown;
    };

export interface SkillImportDeps {
  contentDir: string;
  skillsHome: string;
  projectDir?: string;
  resolveSkillDirForRead: (scope: 'project' | 'global', name: string) => string | null;
  parseFrontmatterDoc: (raw: string) => { frontmatter: Record<string, unknown>; body: string };
  attributeOkArtifactWrite: (actor: ActorIdentity, keyPath: string, summary: string) => void;
  commitOkArtifactWrite: (context: string) => Promise<unknown>;
  shadowHeadSha: (writerId?: string, verifyPathRel?: string) => Promise<string | undefined>;
  artifactWriterId: (actor: ActorIdentity) => string | undefined;
  signalFiles: () => void;
}

export interface SkillImportService {
  runSkillImport(params: {
    acquiredDir: string;
    scope: 'project' | 'global';
    sourceLabel: string;
    ref?: string;
    publisher?: string;
    upstreamSkill?: string;
    subpath?: string;
    actor: ActorIdentity;
  }): Promise<SkillImportOutcome>;
}

export function createSkillImportService(deps: SkillImportDeps): SkillImportService {
  function localSkillHash(skillsRoot: string, name: string): string | undefined {
    return parseSkillDir(resolve(skillsRoot, name))?.contentHash;
  }

  return {
    async runSkillImport(params) {
      const { acquiredDir, scope, sourceLabel, ref, publisher, upstreamSkill, subpath, actor } =
        params;
      const lockBase = scope === 'project' ? deps.projectDir : deps.skillsHome;
      if (!lockBase) {
        return {
          ok: false,
          status: 400,
          urn: 'urn:openknowledge:error:invalid-request',
          title: 'No project root resolved.',
          detail: 'NO_PROJECT_ROOT',
        };
      }
      const oversize = acquiredBundleTooLarge(acquiredDir);
      if (oversize) {
        return {
          ok: false,
          status: 400,
          urn: 'urn:openknowledge:error:invalid-request',
          title: 'Skill bundle exceeds import limits.',
          detail: oversize,
        };
      }
      const acquired = parseSkillDir(acquiredDir);
      if (!acquired) {
        return {
          ok: false,
          status: 422,
          urn: 'urn:openknowledge:error:invalid-request',
          title: 'Source has no readable skill.',
        };
      }
      const limitError = importedBundleLimitError(acquired);
      if (limitError) {
        return {
          ok: false,
          status: 400,
          urn: 'urn:openknowledge:error:invalid-request',
          title: 'Skill bundle exceeds import limits.',
          detail: limitError,
        };
      }

      const lockPath = join(brainStateRoot(lockBase), ...SKILLS_LOCK_REL);
      const lock = readSkillsLockFile(lockPath);
      const importBase = scope === 'project' ? deps.contentDir : deps.skillsHome;
      const importRoot = resolve(importBase, AGENTS_SKILLS_ROOT);
      const dupName = findByContentHash(lock, acquired.contentHash);
      if (dupName && deps.resolveSkillDirForRead(scope, dupName) !== null) {
        return {
          ok: true,
          body: {
            name: dupName,
            path: `${dupName}/SKILL.md`,
            created: false,
            alreadyImported: true,
            collisionRenamedFrom: null,
            provenance: {
              source: sourceLabel,
              ref: ref ?? null,
              contentHash: acquired.contentHash,
              publisher: publisher ?? null,
            },
            warnings: [],
            warningCodes: [],
          },
        };
      }

      const targetName = sanitizeFilename(acquired.name);
      if (
        deps.resolveSkillDirForRead(scope, targetName) !== null ||
        existsSync(resolve(importRoot, targetName, 'SKILL.md'))
      ) {
        return {
          ok: false,
          status: 409,
          urn: 'urn:openknowledge:error:doc-already-exists',
          title: `A different skill named ${targetName} already exists. Nothing was written.`,
        };
      }

      if (resolveSkillPlacementPath(importBase, join(AGENTS_SKILLS_ROOT, targetName)) === null) {
        return {
          ok: false,
          status: 400,
          urn: 'urn:openknowledge:error:invalid-request',
          title: 'Invalid skill destination.',
          detail: 'SKILL_PATH_OUTSIDE_HOME',
        };
      }
      const outsideFile = skillFilesOutsideBoundary(
        importBase,
        join(importRoot, targetName),
        targetName,
        acquired.files.map((f) => f.relPath),
      );
      if (outsideFile !== null) {
        return {
          ok: false,
          status: 400,
          urn: 'urn:openknowledge:error:invalid-request',
          title: outsideFile.message,
          detail: outsideFile.code,
        };
      }

      const acquiredDoc = deps.parseFrontmatterDoc(acquired.skillMd);
      const skillBody = acquiredDoc.body;
      const pack = packMarkerOf(acquiredDoc.frontmatter);
      const upstream = keepUpstreamSkillMd(acquired.skillMd, targetName, acquired.description);
      const wr = applySkillWrite({
        boundary: importBase,
        skillsRoot: importRoot,
        name: targetName,
        body: skillBody,
        frontmatter: {
          name: targetName,
          description: acquired.description,
          ...(pack !== undefined ? { metadata: { pack } } : {}),
        },
        ...(upstream.kind === 'kept' ? { settledContent: upstream.text } : {}),
      });
      if (!wr.ok) {
        return {
          ok: false,
          status: 400,
          urn: 'urn:openknowledge:error:invalid-request',
          title: 'Failed to write imported skill.',
          detail: wr.error.code,
          cause: new Error(wr.error.message),
        };
      }
      const warnings = [
        ...wr.warnings,
        ...(upstream.kind === 'unkeepable'
          ? [keysNotKeptWarning(targetName, upstream.problem)]
          : []),
      ];
      for (const f of acquired.files) {
        const br = applySkillBundleFileWrite({
          boundary: importBase,
          skillsRoot: importRoot,
          name: targetName,
          relPath: f.relPath,
          content: f.content,
          bytes: f.bytes,
          limits: SKILL_IMPORT_WRITE_LIMITS,
        });
        if (!br.ok) {
          const rollback = applySkillDelete({ skillsRoot: importRoot, name: targetName });
          return {
            ok: false,
            status: rollback.ok ? 400 : 500,
            urn: rollback.ok
              ? 'urn:openknowledge:error:invalid-request'
              : 'urn:openknowledge:error:internal',
            title: 'Failed to write the complete imported skill bundle.',
            detail: `${f.relPath}: ${br.error.code}`,
            cause: new Error(
              rollback.ok
                ? br.error.message
                : `${br.error.message}; rollback: ${rollback.error.message}`,
            ),
          };
        }
      }

      if (scope === 'project') {
        deps.attributeOkArtifactWrite(
          actor,
          `${AGENTS_SKILLS_ROOT}/${targetName}/SKILL.md`,
          `skill-import: ${sourceLabel} -> ${AGENTS_SKILLS_ROOT}/${targetName}/SKILL.md`,
        );
        await deps.commitOkArtifactWrite('skill-import');
      }

      const importedLocalHash = localSkillHash(importRoot, targetName);
      const importedPlugin = inspectPluginSource(sourceLabel);
      const importedBaselineRef =
        scope === 'project'
          ? await deps.shadowHeadSha(
              deps.artifactWriterId(actor),
              `${AGENTS_SKILLS_ROOT}/${targetName}`,
            )
          : undefined;
      await mutateSkillsLock(lockPath, (current) =>
        upsertLockEntry(current, targetName, {
          source: sourceLabel,
          ...(importedPlugin ? { pluginProvider: importedPlugin.provider } : {}),
          ref,
          contentHash: acquired.contentHash,
          files: acquired.files.map((file) => file.relPath),
          ...(importedLocalHash !== undefined ? { localHash: importedLocalHash } : {}),
          ...(importedBaselineRef !== undefined ? { baselineRef: importedBaselineRef } : {}),
          publisher,
          importedAt: new Date().toISOString(),
          ...(upstreamSkill !== undefined ? { skill: upstreamSkill } : {}),
          ...(subpath !== undefined ? { subpath } : {}),
        }),
      );

      deps.signalFiles();
      return {
        ok: true,
        body: {
          name: targetName,
          path: `${AGENTS_SKILLS_ROOT}/${targetName}/SKILL.md`,
          created: wr.created,
          alreadyImported: false,
          collisionRenamedFrom: null,
          provenance: {
            source: sourceLabel,
            ref: ref ?? null,
            contentHash: acquired.contentHash,
            publisher: publisher ?? null,
          },
          warnings,
          warningCodes: wr.warningCodes,
        },
      };
    },
  };
}
