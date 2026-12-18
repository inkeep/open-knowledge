import {
  type AcpToolIdentity,
  asRecord,
  identifyOpenKnowledgeToolCall,
  openKnowledgeToolName,
  stringField,
  unwrapMcpInput,
} from '@inkeep/openknowledge-core/acp/tool-call-input';
import { fileNameTitle } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { graphemePrefix } from '@inkeep/openknowledge-core/utils/grapheme-clip';
import { plural, t } from '@lingui/core/macro';

export type ToolCallGlyph =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'link'
  | 'history'
  | 'install'
  | 'restore'
  | 'other';

export interface ToolCallDisplay {
  text: string;
  glyph: ToolCallGlyph;
  preview?: string;
  verbatim?: true;
}

const PREVIEW_KEYS = [
  'command',
  'path',
  'file_path',
  'filePath',
  'query',
  'pattern',
  'url',
  'prompt',
];

const PREVIEW_LIMIT = 60;

function argumentValue(rawInput: unknown): string | undefined {
  const record = asRecord(unwrapMcpInput(rawInput)?.args ?? rawInput);
  const value = PREVIEW_KEYS.map((key) => stringField(record, key)).find(
    (candidate): candidate is string => candidate !== null,
  );
  const line = value?.trim().split('\n')[0]?.trim();
  return line === undefined || line === '' ? undefined : line;
}

function ellipsize(line: string): string {
  return line.length > PREVIEW_LIMIT ? `${graphemePrefix(line, PREVIEW_LIMIT).trimEnd()}…` : line;
}

interface ToolCallFacts {
  title: string;
  toolKind: string;
  rawInput: unknown;
  identity: AcpToolIdentity | null;
}

function mcpServerTool(identity: AcpToolIdentity | null): { server: string; tool: string } | null {
  return identity?.server == null ? null : { server: identity.server, tool: identity.tool };
}

function mcpServerAndTool(identity: AcpToolIdentity | null): string | null {
  const mcp = mcpServerTool(identity);
  return mcp === null ? null : `${mcp.server} · ${mcp.tool}`;
}

function pathsOf(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() === '' ? [] : [value.trim()];
  if (Array.isArray(value)) return value.flatMap(pathsOf);
  if (typeof value === 'object' && value !== null) {
    return pathsOf((value as { path?: unknown }).path);
  }
  return [];
}

const TARGET_KEYS = ['document', 'documents', 'folder', 'file', 'asset', 'path', 'from', 'name'];

function targetPaths(args: Record<string, unknown>): string[] {
  for (const key of TARGET_KEYS) {
    const found = pathsOf(args[key]);
    if (found.length > 0) return found;
  }
  return [];
}

const INLINE_MAX = 120;

function inlineText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (collapsed === '') return null;
  return collapsed.length > INLINE_MAX
    ? `${graphemePrefix(collapsed, INLINE_MAX - 1)}…`
    : collapsed;
}

function linkedPageLabel(name: unknown): string | null {
  const text = inlineText(name);
  return text === null ? null : fileNameTitle(text);
}

function deadLinkSources(op: Record<string, unknown>): readonly unknown[] | undefined {
  return Array.isArray(op.sourcePaths) ? op.sourcePaths : undefined;
}

function deadLinksText(op: Record<string, unknown>): string | null {
  const sources = deadLinkSources(op);
  if (sources === undefined) return t`OpenKnowledge looked for broken links in the brain`;
  if (sources.length === 0) return null;
  const page = sources.length === 1 ? linkedPageLabel(sources[0]) : null;
  return page === null ? null : t`OpenKnowledge looked for broken links in ${page}`;
}

function brainLinksText(op: Record<string, unknown>): string | null {
  const page = linkedPageLabel(op.path);
  switch (stringField(op, 'kind')) {
    case 'list_backlinks':
      return page === null ? null : t`OpenKnowledge looked up backlinks to ${page}`;
    case 'list_forward':
      return page === null ? null : t`OpenKnowledge looked up the links in ${page}`;
    case 'list_dead':
      return deadLinksText(op);
    case 'list_orphans':
      return t`OpenKnowledge looked for orphan pages`;
    case 'list_hubs':
      return t`OpenKnowledge looked up the most-linked pages`;
    default:
      return null;
  }
}

function openKnowledgeDisplay(tool: string, args: Record<string, unknown>): ToolCallDisplay {
  const found = targetPaths(args);
  const first = found[0];
  const subject: string | null =
    found.length > 1
      ? t`${plural(found.length, { one: '# document', other: '# documents' })}`
      : first === undefined
        ? null
        : fileNameTitle(first);

  switch (tool) {
    case 'write':
      return {
        glyph: 'edit',
        text:
          subject === null
            ? t`OpenKnowledge wrote a document`
            : t`OpenKnowledge wrote to ${subject}`,
      };
    case 'edit':
      return {
        glyph: 'edit',
        text:
          subject === null
            ? t`OpenKnowledge edited a document`
            : t`OpenKnowledge edited ${subject}`,
      };
    case 'delete':
      return {
        glyph: 'delete',
        text:
          subject === null
            ? t`OpenKnowledge deleted a document`
            : t`OpenKnowledge deleted ${subject}`,
      };
    case 'move': {
      const to = pathsOf(args.to)[0];
      if (subject === null || to === undefined) {
        return { glyph: 'move', text: t`OpenKnowledge moved a document` };
      }
      const destination = fileNameTitle(to);
      return { glyph: 'move', text: t`OpenKnowledge moved ${subject} to ${destination}` };
    }
    case 'search': {
      const query = inlineText(args.query);
      return {
        glyph: 'search',
        text:
          query === null
            ? t`OpenKnowledge searched the knowledge base`
            : t`OpenKnowledge searched for ${query}`,
      };
    }
    case 'exec': {
      const command = inlineText(args.command);
      return {
        glyph: 'execute',
        text: command === null ? t`OpenKnowledge ran a command` : t`OpenKnowledge ran ${command}`,
      };
    }
    case 'links':
      return {
        glyph: 'link',
        text:
          brainLinksText(asRecord(args.op)) ??
          (subject === null
            ? t`OpenKnowledge looked at the link graph`
            : t`OpenKnowledge looked up links for ${subject}`),
      };
    case 'history':
      return {
        glyph: 'history',
        text:
          subject === null
            ? t`OpenKnowledge read the edit history`
            : t`OpenKnowledge read the history of ${subject}`,
      };
    case 'skills':
      return { glyph: 'read', text: t`OpenKnowledge listed the installed skills` };
    case 'install':
      return {
        glyph: 'install',
        text:
          subject === null
            ? t`OpenKnowledge installed a skill`
            : t`OpenKnowledge installed ${subject}`,
      };
    case 'import': {
      const source = inlineText(args.skill) ?? inlineText(args.source);
      return {
        glyph: 'install',
        text:
          source === null ? t`OpenKnowledge imported a skill` : t`OpenKnowledge imported ${source}`,
      };
    }
    case 'palette':
      return { glyph: 'read', text: t`OpenKnowledge looked up the authoring palette` };
    case 'preview_url':
      return { glyph: 'fetch', text: t`OpenKnowledge opened the live preview` };
    case 'restore_version':
      return {
        glyph: 'restore',
        text:
          subject === null
            ? t`OpenKnowledge restored an earlier version`
            : t`OpenKnowledge restored an earlier version of ${subject}`,
      };
    default:
      return { glyph: 'other', text: t`OpenKnowledge ran ${tool}` };
  }
}

const KIND_GLYPHS: Record<string, ToolCallGlyph> = {
  read: 'read',
  edit: 'edit',
  delete: 'delete',
  move: 'move',
  search: 'search',
  execute: 'execute',
  think: 'think',
  fetch: 'fetch',
  switch_mode: 'switch_mode',
};

function kindLabel(toolKind: string): string | null {
  switch (toolKind) {
    case 'read':
      return t`Read`;
    case 'edit':
      return t`Edit`;
    case 'delete':
      return t`Delete`;
    case 'move':
      return t`Move`;
    case 'search':
      return t`Search`;
    case 'execute':
      return t`Run`;
    case 'fetch':
      return t`Fetch`;
    case 'think':
      return t`Think`;
    default:
      return null;
  }
}

function openKnowledgePurpose(tool: string): string | null {
  switch (tool) {
    case 'exec':
      return t`Reads documents and folders in this brain with read-only shell commands`;
    case 'search':
      return t`Finds documents and files in this brain by title, content, or path`;
    case 'history':
      return t`Reads the version history of a document or skill`;
    case 'links':
      return t`Reads the link graph: what links to what`;
    case 'skills':
      return t`Finds skills and reads what's installed`;
    case 'palette':
      return t`Reads the authoring palette so new documents match the brain's style`;
    case 'preview_url':
      return t`Gets the link that opens this brain or a document in the app`;
    case 'write':
      return t`Creates or replaces a document, folder, skill, or asset`;
    case 'edit':
      return t`Edits a document or skill in place`;
    case 'delete':
      return t`Deletes a document, folder, skill, or asset`;
    case 'move':
      return t`Moves or renames a document, folder, asset, or skill`;
    case 'install':
      return t`Makes a skill available in more places, or removes it from one`;
    case 'import':
      return t`Imports a skill into this brain`;
    case 'restore_version':
      return t`Restores a document or skill to an earlier version`;
    default:
      return null;
  }
}

function kindPurpose(toolKind: string): string | null {
  switch (toolKind) {
    case 'read':
      return t`Reads a file`;
    case 'edit':
      return t`Edits a file`;
    case 'delete':
      return t`Deletes a file`;
    case 'move':
      return t`Moves or renames a file`;
    case 'search':
      return t`Searches files`;
    case 'execute':
      return t`Runs a shell command`;
    case 'fetch':
      return t`Fetches a web page`;
    case 'think':
      return t`Reasons before acting`;
    case 'switch_mode':
      return t`Switches the agent's mode`;
    default:
      return null;
  }
}

export function describeToolPurpose(call: ToolCallFacts): string | null {
  const tool = openKnowledgeToolName(call.identity);
  if (tool !== null) return openKnowledgePurpose(tool);
  const mcp = mcpServerTool(call.identity);
  if (mcp !== null) {
    const { server, tool: mcpTool } = mcp;
    return t`${mcpTool} from the ${server} MCP server`;
  }
  return kindPurpose(call.toolKind);
}

export function toolRunLabel(call: ToolCallFacts): string {
  const tool = openKnowledgeToolName(call.identity);
  if (tool !== null) return `OpenKnowledge ${tool.replace(/_/g, ' ')}`;
  return (
    mcpServerAndTool(call.identity) ?? call.identity?.name ?? kindLabel(call.toolKind) ?? call.title
  );
}

export function toolRunKey(call: ToolCallFacts): string {
  const tool = openKnowledgeToolName(call.identity);
  if (tool !== null) return `ok:${tool}`;
  const mcp = mcpServerTool(call.identity);
  if (mcp !== null) return `mcp:${mcp.server}.${mcp.tool}`;
  if (call.identity !== null) return `tool:${call.identity.name}`;
  return kindLabel(call.toolKind) === null
    ? `title:${call.toolKind}:${call.title}`
    : `kind:${call.toolKind}`;
}

export function describeToolCall(call: ToolCallFacts): ToolCallDisplay {
  const openKnowledge = identifyOpenKnowledgeToolCall(call.identity, call.rawInput);
  if (openKnowledge !== null) return openKnowledgeDisplay(openKnowledge.tool, openKnowledge.args);
  const text = mcpServerAndTool(call.identity) ?? call.title;
  const value = argumentValue(call.rawInput);
  const redundant = value !== undefined && text.includes(value);
  return {
    text,
    verbatim: true,
    glyph: KIND_GLYPHS[call.toolKind] ?? 'other',
    ...(value === undefined || redundant ? {} : { preview: ellipsize(value) }),
  };
}
