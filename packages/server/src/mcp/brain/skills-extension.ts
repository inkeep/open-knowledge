import { posix } from 'node:path';
import { buildSkillUri, locateServedSkillPath, parseSkillUri } from '@inkeep/openknowledge-core';
import { type McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ServedSkill, SkillCatalog } from '../../skills-served/catalog.ts';
import type { StudioSkillStoreFor } from '../../skills-served/studio-store.ts';

export const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';
const SKILL_PROVENANCE_META_KEY = 'ai.openknowledge/skill';

export interface BrainSkillsSource {
  readonly projectId: string;
  readonly catalog: SkillCatalog;
  readonly stores?: StudioSkillStoreFor;
}

export type ServableSkill = Extract<ServedSkill, { servable: true }>;

const CACHE = { ttlMs: 0, cacheScope: 'private' } as const;

function skillFileMimeType(path: string): string {
  return path.endsWith('.md') ? 'text/markdown' : 'text/plain';
}

function skillEntry(brainId: string, skill: ServableSkill) {
  return {
    uri: buildSkillUri(brainId, `${skill.path}/SKILL.md`),
    name: skill.name,
    description: skill.description,
    frontmatter: skill.frontmatter,
    resources: skill.files.map((file) => ({
      uri: buildSkillUri(brainId, file.path),
      name: file.path.slice(skill.path.length + 1),
      mimeType: skillFileMimeType(file.path),
      digest: file.digest,
      size: file.size,
    })),
    _meta: {
      [SKILL_PROVENANCE_META_KEY]: {
        projectId: brainId,
        path: skill.path,
        hostFolders: skill.copies.map((copy) => posix.dirname(copy)),
      },
    },
  };
}

export async function servableSkills(catalog: SkillCatalog): Promise<ServableSkill[]> {
  return (await catalog.listServedSkills()).filter(
    (skill): skill is ServableSkill => skill.servable,
  );
}

const SKILL_URI_TEMPLATE = 'skill://{brain}/{+path}';

function unserved(uri: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, `No skill is served at ${uri}`, {
    uri,
  });
}

export function registerSkillsExtension(mcp: McpServer, source: BrainSkillsSource): void {
  mcp.server.setRequestHandler('resources/list', async () => ({
    resources: (await servableSkills(source.catalog)).map((skill) => ({
      uri: buildSkillUri(source.projectId, `${skill.path}/SKILL.md`),
      name: skill.name,
      description: skill.description,
      mimeType: 'text/markdown',
    })),
  }));
  mcp.server.setRequestHandler('resources/templates/list', () => ({
    resourceTemplates: [
      {
        uriTemplate: SKILL_URI_TEMPLATE,
        name: 'skill',
        description: "A file inside one of this brain's skills.",
      },
    ],
  }));
  mcp.server.setRequestHandler('resources/read', async (request) => {
    const { uri } = request.params;
    const path = parseSkillUri(uri, source.projectId)?.path;
    const read = path === undefined ? undefined : await source.catalog.readServedSkillFile(path);
    if (!path || !read?.skill.servable) throw unserved(uri);
    return {
      contents: [
        {
          uri: buildSkillUri(source.projectId, read.path),
          mimeType: skillFileMimeType(read.path),
          text: read.text,
        },
      ],
      ...CACHE,
    };
  });
  mcp.server.setRequestHandler(
    'skills/list',
    { params: z.looseObject({ cursor: z.string().optional() }) },
    async () => ({
      skills: (await servableSkills(source.catalog)).map((skill) =>
        skillEntry(source.projectId, skill),
      ),
      ...CACHE,
    }),
  );
  mcp.server.setRequestHandler(
    'skills/get',
    { params: z.looseObject({ uri: z.string() }) },
    async ({ uri }) => {
      const path = parseSkillUri(uri, source.projectId)?.path;
      const located = path === undefined ? null : locateServedSkillPath(path);
      const skill =
        located?.rel === 'SKILL.md' &&
        (await source.catalog.listServedSkills({ name: located.name })).find(
          (candidate): candidate is ServableSkill =>
            candidate.servable && `${candidate.path}/SKILL.md` === path,
        );
      if (!skill) throw unserved(uri);
      return { skill: skillEntry(source.projectId, skill), ...CACHE };
    },
  );
}
