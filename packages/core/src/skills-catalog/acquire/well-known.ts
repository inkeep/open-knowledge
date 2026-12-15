import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SkillFetchError } from './errors.ts';
import { fetchWebsiteSkill } from './website-fetch.ts';
import {
  discoverWellKnownSkills as discoverIndexSkills,
  fetchWellKnownSkillFiles,
  readWellKnownIndex as readIndex,
  type WellKnownFetchOptions,
  type WellKnownIndex,
  type WellKnownSkillSummary,
  type WellKnownSourceSpec,
} from './well-known-index.ts';

export type {
  WellKnownFetchOptions,
  WellKnownIndex,
  WellKnownSkillSummary,
  WellKnownSourceSpec,
} from './well-known-index.ts';

export function readWellKnownIndex(
  origin: string,
  opts: WellKnownFetchOptions = {},
): Promise<WellKnownIndex> {
  return readIndex(origin, { ...opts, fetchImpl: opts.fetchImpl ?? fetchWebsiteSkill });
}

export function discoverWellKnownSkills(
  origin: string,
  opts: WellKnownFetchOptions = {},
): Promise<WellKnownSkillSummary[]> {
  return discoverIndexSkills(origin, { ...opts, fetchImpl: opts.fetchImpl ?? fetchWebsiteSkill });
}

export interface FetchedWellKnownSkill {
  readonly dir: string;
  readonly cleanup: () => void;
}

export async function fetchWellKnownSkill(
  spec: WellKnownSourceSpec,
  opts: WellKnownFetchOptions = {},
): Promise<FetchedWellKnownSkill> {
  const { name, files } = await fetchWellKnownSkillFiles(spec, {
    ...opts,
    fetchImpl: opts.fetchImpl ?? fetchWebsiteSkill,
  });
  const tmp = mkdtempSync(join(tmpdir(), 'ok-skill-site-'));
  const skillDir = join(tmp, name);
  try {
    for (const file of files) {
      const destination = join(skillDir, ...file.path.split('/'));
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, file.bytes);
    }
    return { dir: skillDir, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    throw new SkillFetchError(
      `Could not fetch website skill ${spec.skill}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
