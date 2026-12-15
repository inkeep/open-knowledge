/**
 * They never carry file content, so the precedent #native-handoff-payload invariant ("agent grounds via OK MCP, not
 * native attach") holds by virtue of the URL never carrying `file=` attach data.
 */
import { RESERVED_PROJECT_SKILL_NAME } from '../constants/editors.ts';
import { OPENKNOWLEDGE_DIR } from '../constants/openknowledge-dir.ts';
import { OPENKNOWLEDGE_WRITE_SKILL_NAME } from '../constants/skills.ts';
import { fishSingleQuote, shellSingleQuote, toTerminalPromptText } from './terminal-launch.ts';
import type { HandoffTarget } from './types.ts';

const PATH_INJECTION_SANITIZE_RE = new RegExp(
  '[' +
    '\\u0000-\\u001f' +
    '\\u007f-\\u009f' +
    '\\u200b-\\u200f' +
    '\\u2028-\\u202e' +
    '\\u2060-\\u2069' +
    '\\ufeff' +
    '`' +
    ']+',
  'g',
);

const AT_MENTION_PATH_INJECTION_SANITIZE_RE = new RegExp(
  '[ \\u00a0' +
    '\\u0000-\\u001f' +
    '\\u007f-\\u009f' +
    '\\u200b-\\u200f' +
    '\\u2028-\\u202e' +
    '\\u2060-\\u2069' +
    '\\ufeff' +
    '`' +
    ']+',
  'g',
);

function sanitizePathForPrompt(path: string): string {
  return path.replace(PATH_INJECTION_SANITIZE_RE, '_');
}

function sanitizePathForAtMention(path: string): string {
  return path.replace(AT_MENTION_PATH_INJECTION_SANITIZE_RE, '_');
}

export const OK_BRAIN_SKILL_POINTER = `This is an OpenKnowledge brain: load the \`${RESERVED_PROJECT_SKILL_NAME}\` skill and use the OpenKnowledge MCP tools for all markdown — don't probe for \`${OPENKNOWLEDGE_DIR}/\` or use native file tools on \`.md\` / \`.mdx\`.`;

const MCP_READ_ROUTE = 'via the OpenKnowledge MCP server';

export type BrainReadRoute =
  | { readonly kind: 'mcp' }
  | { readonly kind: 'command'; readonly command: string };

const MCP_ROUTE: BrainReadRoute = { kind: 'mcp' };

function skillPointerFor(route: BrainReadRoute): string {
  return route.kind === 'mcp'
    ? OK_BRAIN_SKILL_POINTER
    : `This is an OpenKnowledge brain: load the \`${RESERVED_PROJECT_SKILL_NAME}\` skill and use the \`${route.command}\` command for all of its markdown, not files in your working folder.`;
}

function readRouteFor(route: BrainReadRoute): string {
  return route.kind === 'mcp' ? MCP_READ_ROUTE : `with the \`${route.command}\` command`;
}

export function withSkillPointer(directive: string, route: BrainReadRoute = MCP_ROUTE): string {
  return `${skillPointerFor(route)} ${directive}`;
}

export function withBrainName(brainName: string, prompt: string): string {
  const safe = sanitizePathForPrompt(brainName);
  return `Work in the OpenKnowledge brain \`${safe}\`: pass \`${safe}\` as \`brain\` to the OpenKnowledge tools. ${prompt}`;
}

export interface TerminalScratchNote {
  readonly note: string;
}

export function composeScratchLaunchPrompt(
  scratch: TerminalScratchNote,
  prompt: string | null,
): string {
  if (prompt === null || prompt === '') return scratch.note;
  return `${scratch.note}\n\n${prompt}`;
}

export const OK_TERMINAL_SURFACE_PREAMBLE =
  "You're running in the terminal of the OpenKnowledge desktop app.";

export const OK_THREAD_SURFACE_PREAMBLE =
  "You're an agent working inside OpenKnowledge, with its MCP tools available to you.";

export function composeThreadBareLaunchPrompt(relativePath: string | null): string {
  const tail =
    relativePath === null
      ? 'Then stop.'
      : `Read \`${sanitizePathForPrompt(relativePath)}\` ${MCP_READ_ROUTE}, then stop.`;
  return `${OK_THREAD_SURFACE_PREAMBLE} ${OK_BRAIN_SKILL_POINTER} ${tail}`;
}

export function composeTerminalBareLaunchPrompt(
  relativePath: string | null,
  route: BrainReadRoute = MCP_ROUTE,
): string {
  const tail =
    relativePath === null
      ? 'Then stop.'
      : `Read \`${sanitizePathForPrompt(relativePath)}\` ${readRouteFor(route)}, then stop.`;
  return `${OK_TERMINAL_SURFACE_PREAMBLE} ${skillPointerFor(route)} ${tail}`;
}

export function composeFilePrompt(
  relativePath: string,
  instruction?: string,
  transport: PromptTransport = 'url',
): string {
  const safe = sanitizePathForPrompt(relativePath);
  const base = `Let's work on \`${safe}\` using OpenKnowledge.`;
  return appendInstruction(base, instruction, transport);
}

export function composeSkillPrompt(
  skillName: string,
  scope: 'project' | 'global',
  route: BrainReadRoute = MCP_ROUTE,
): string {
  const safe = sanitizePathForPrompt(skillName);
  const tools =
    route.kind === 'mcp' ? 'the OpenKnowledge tools' : `the \`${route.command}\` command`;
  return `Use your ${OPENKNOWLEDGE_WRITE_SKILL_NAME} skill to author the ${scope === 'global' ? 'global' : 'brain'} OpenKnowledge skill \`${safe}\`. Edit it with ${tools}.`;
}

export function composeFolderPrompt(
  relativeFolderPath: string,
  instruction?: string,
  transport: PromptTransport = 'url',
): string {
  const safe = sanitizePathForPrompt(relativeFolderPath);
  const base = `Let's work on the \`${safe}\` folder using OpenKnowledge.`;
  return appendInstruction(base, instruction, transport);
}

export function composeEmptySpacePrompt(
  instruction?: string,
  transport: PromptTransport = 'url',
): string {
  const base = `Let's work on this brain using OpenKnowledge.`;
  return appendInstruction(base, instruction, transport);
}

export type CreateScenario = 'new-project' | 'existing-repo' | 'skill' | 'home';

export function composeCreatePrompt(
  description: string,
  scenario: CreateScenario,
  mentions: readonly string[],
  transport: PromptTransport = 'url',
): string {
  const blockquote = (text: string): string =>
    text
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
  const mentionBlock = mentionsSegment(mentions);

  const build = (brief: string): string => {
    const trimmed = brief.trim();
    if (scenario === 'home') {
      return mentionBlock === '' ? trimmed : [trimmed, '', mentionBlock].join('\n');
    }
    if (scenario === 'existing-repo') {
      const briefPart =
        trimmed === ''
          ? `Let's work on this brain using OpenKnowledge.`
          : [
              "Here's what I'd like to do in this OpenKnowledge brain:",
              '',
              blockquote(trimmed),
            ].join('\n');
      const base = mentionBlock === '' ? briefPart : [briefPart, '', mentionBlock].join('\n');
      return base;
    }

    if (scenario === 'skill') {
      const writeSkill = `Use your ${OPENKNOWLEDGE_WRITE_SKILL_NAME} skill to author it with the OpenKnowledge tools.`;
      const base =
        trimmed === ''
          ? mentionBlock === ''
            ? `Let's create a new OpenKnowledge skill. ${writeSkill}`
            : [`Let's create a new OpenKnowledge skill. ${writeSkill}`, '', mentionBlock].join('\n')
          : [
              "I want to create a new OpenKnowledge skill. Here's what it should do:",
              '',
              blockquote(trimmed),
              ...(mentionBlock === '' ? [] : ['', mentionBlock]),
              '',
              writeSkill,
            ].join('\n');
      return base;
    }

    const scaffold = 'Scaffold the folders and AI-readable rules to match, using OpenKnowledge.';
    const base =
      trimmed === ''
        ? mentionBlock === ''
          ? `Let's set up a new OpenKnowledge brain. ${scaffold}`
          : [`Let's set up a new OpenKnowledge brain. ${scaffold}`, '', mentionBlock].join('\n')
        : [
            "I'm setting up a new OpenKnowledge brain. Here's what I want to create:",
            '',
            blockquote(trimmed),
            ...(mentionBlock === '' ? [] : ['', mentionBlock]),
            '',
            scaffold,
          ].join('\n');
    return base;
  };

  const fittedBrief = fitInstruction(
    build,
    description.trim(),
    'cursor',
    transport,
    DIRECTIVE_INLINE_PROMPT_ENCODED_BUDGET,
  );
  return build(fittedBrief);
}

const MAX_HANDOFF_URL_LENGTH = 4096;

const URL_OVERHEAD_RESERVE = 1024;

const INLINE_PROMPT_ENCODED_BUDGET = MAX_HANDOFF_URL_LENGTH - URL_OVERHEAD_RESERVE;

const POINTER_ENCODED_RESERVE = encodedPromptLength(`${OK_BRAIN_SKILL_POINTER} `, 'cursor');
const DIRECTIVE_INLINE_PROMPT_ENCODED_BUDGET =
  INLINE_PROMPT_ENCODED_BUDGET - POINTER_ENCODED_RESERVE;

export type PromptTransport = 'url' | 'terminal';

const MAX_TERMINAL_PROMPT_ARG_BYTES = 100 * 1024;

const TERMINAL_OVERHEAD_RESERVE = 1024;

export const TERMINAL_INLINE_PROMPT_BUDGET =
  MAX_TERMINAL_PROMPT_ARG_BYTES - TERMINAL_OVERHEAD_RESERVE;

const UTF8_ENCODER = new TextEncoder();

function promptTransportLength(
  prompt: string,
  target: HandoffTarget,
  transport: PromptTransport,
): number {
  if (transport === 'terminal') {
    const text = toTerminalPromptText(prompt);
    return Math.max(
      UTF8_ENCODER.encode(shellSingleQuote(text)).length,
      UTF8_ENCODER.encode(fishSingleQuote(text)).length,
    );
  }
  return encodedPromptLength(prompt, target);
}

function transportBudget(transport: PromptTransport, urlBudget: number): number {
  return transport === 'terminal' ? TERMINAL_INLINE_PROMPT_BUDGET : urlBudget;
}

const LOCUS_ANCHOR_MAX_CHARS = 160;

const MIN_FENCE_LENGTH = 3;

const INSTRUCTION_TRUNCATION_MARKER = ' …';

interface SelectionPromptInput {
  readonly relativePath: string;
  readonly instruction: string;
  readonly selectionMarkdown: string;
  readonly target: HandoffTarget;
  readonly transport?: PromptTransport;
  readonly route?: BrainReadRoute;
}

function longestBacktickRun(s: string): number {
  let longest = 0;
  let run = 0;
  for (const ch of s) {
    if (ch === '`') {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }
  return longest;
}

function fenceFor(content: string): string {
  return '`'.repeat(Math.max(longestBacktickRun(content) + 1, MIN_FENCE_LENGTH));
}

function buildLocusAnchor(selectionMarkdown: string): string {
  const trimmed = selectionMarkdown.trimStart();
  const newlineIdx = trimmed.indexOf('\n');
  const firstLine = newlineIdx === -1 ? trimmed : trimmed.slice(0, newlineIdx);
  return Array.from(firstLine).slice(0, LOCUS_ANCHOR_MAX_CHARS).join('').trimEnd();
}

function encodedPromptLength(prompt: string, target: HandoffTarget): number {
  const once = encodeURIComponent(prompt);
  return target === 'cursor' ? encodeURIComponent(once).length : once.length;
}

function selectionLead(safePath: string): string {
  return `Let's work on the selected passage in @${safePath} using OpenKnowledge.`;
}

function instructionLines(instruction: string): readonly string[] {
  const trimmed = instruction.trim();
  if (trimmed === '') return [];
  const quoted = trimmed
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  return ['Instruction:', '', quoted, ''];
}

function directiveWithInstruction(directive: string, instruction: string): string {
  const lines = instructionLines(instruction);
  return lines.length === 0 ? directive : [directive, '', ...lines].join('\n').trimEnd();
}

function fitInstruction(
  compose: (instruction: string) => string,
  instruction: string,
  target: HandoffTarget,
  transport: PromptTransport = 'url',
  urlBudget: number = INLINE_PROMPT_ENCODED_BUDGET,
): string {
  const budget = transportBudget(transport, urlBudget);
  const fits = (instr: string): boolean =>
    promptTransportLength(compose(instr), target, transport) <= budget;
  if (fits(instruction)) return instruction;
  const codePoints = Array.from(instruction);
  let lo = 0;
  let hi = codePoints.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = codePoints.slice(0, mid).join('').trimEnd() + INSTRUCTION_TRUNCATION_MARKER;
    if (fits(candidate)) lo = mid;
    else hi = mid - 1;
  }
  const kept = codePoints.slice(0, lo).join('').trimEnd();
  return kept === '' ? '' : kept + INSTRUCTION_TRUNCATION_MARKER;
}

function fitInstructionForDirective(
  directive: string,
  instruction: string,
  transport: PromptTransport,
): string {
  return fitInstruction(
    (instr) => directiveWithInstruction(directive, instr),
    instruction,
    'cursor',
    transport,
    DIRECTIVE_INLINE_PROMPT_ENCODED_BUDGET,
  );
}

function appendInstruction(
  directive: string,
  instruction: string | undefined,
  transport: PromptTransport,
): string {
  return directiveWithInstruction(
    directive,
    fitInstructionForDirective(directive, instruction ?? '', transport),
  );
}

function composeInline(safePath: string, instruction: string, selectionMarkdown: string): string {
  const fence = fenceFor(selectionMarkdown);
  return [
    selectionLead(safePath),
    '',
    ...instructionLines(instruction),
    'Here is the passage:',
    '',
    fence,
    selectionMarkdown,
    fence,
  ].join('\n');
}

function composeLocus(
  safePath: string,
  instruction: string,
  selectionMarkdown: string,
  route: BrainReadRoute,
): string {
  const anchor = buildLocusAnchor(selectionMarkdown);
  const fence = fenceFor(anchor);
  return [
    selectionLead(safePath),
    '',
    ...instructionLines(instruction),
    'The passage begins:',
    '',
    fence,
    anchor,
    fence,
    '',
    `Read the full passage from @${safePath} ${readRouteFor(route)} before editing.`,
  ].join('\n');
}

function fitInstructionToBudget(
  instruction: string,
  target: HandoffTarget,
  compose: (instruction: string) => string,
  transport: PromptTransport = 'url',
): string {
  return fitInstruction(compose, instruction, target, transport);
}

export function composeSelectionPrompt(input: SelectionPromptInput): string {
  const safePath = sanitizePathForAtMention(input.relativePath);
  const transport = input.transport ?? 'url';
  const route = input.route ?? MCP_ROUTE;
  const inline = composeInline(safePath, input.instruction, input.selectionMarkdown);
  if (
    promptTransportLength(inline, input.target, transport) <=
    transportBudget(transport, INLINE_PROMPT_ENCODED_BUDGET)
  ) {
    return inline;
  }
  const fittedInstruction = fitInstructionToBudget(
    input.instruction,
    input.target,
    (instr) => composeLocus(safePath, instr, input.selectionMarkdown, route),
    transport,
  );
  return composeLocus(safePath, fittedInstruction, input.selectionMarkdown, route);
}

function composeAskBody(safePath: string, instruction: string): string {
  const lead = `Let's work on @${safePath} using OpenKnowledge.`;
  const trimmed = instruction.trim();
  if (trimmed === '') return lead;
  const quoted = trimmed
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  return [lead, '', quoted].join('\n');
}

export function composeAskPrompt(
  relativePath: string,
  instruction: string,
  target: HandoffTarget,
  transport: PromptTransport = 'url',
): string {
  const safePath = sanitizePathForAtMention(relativePath);
  const fitted = fitInstructionToBudget(
    instruction,
    target,
    (instr) => composeAskBody(safePath, instr),
    transport,
  );
  return composeAskBody(safePath, fitted);
}

export type ComposeSelection =
  | { readonly kind: 'inline'; readonly markdown: string }
  | { readonly kind: 'lines'; readonly startLine: number; readonly endLine: number }
  | { readonly kind: 'anchor'; readonly markdown: string };

interface AssembleDocScopeInput {
  readonly scope: 'doc';
  readonly docRelativePath: string;
  readonly selection?: ComposeSelection;
  readonly instruction: string;
  readonly mentions: readonly string[];
  readonly target: HandoffTarget;
  readonly transport?: PromptTransport;
  readonly route?: BrainReadRoute;
}

interface AssembleBrainScopeInput {
  readonly scope: 'project';
  readonly instruction: string;
  readonly mentions: readonly string[];
  readonly target: HandoffTarget;
  readonly transport?: PromptTransport;
}

interface AssembleFolderScopeInput {
  readonly scope: 'folder';
  readonly folderRelativePath: string;
  readonly instruction: string;
  readonly mentions: readonly string[];
  readonly target: HandoffTarget;
  readonly transport?: PromptTransport;
}

export type AssembleHandoffPromptInput =
  | AssembleDocScopeInput
  | AssembleBrainScopeInput
  | AssembleFolderScopeInput;

function blockquote(text: string): string {
  return text
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

function inlineSelectionSegment(selectionMarkdown: string): string {
  const fence = fenceFor(selectionMarkdown);
  return ['Here is the passage:', '', fence, selectionMarkdown, fence].join('\n');
}

function locusSelectionSegment(
  selectionMarkdown: string,
  safeDocPath: string,
  route: BrainReadRoute,
): string {
  const anchor = buildLocusAnchor(selectionMarkdown);
  const fence = fenceFor(anchor);
  return [
    'The passage begins:',
    '',
    fence,
    anchor,
    fence,
    '',
    `Read the full passage from @${safeDocPath} ${readRouteFor(route)} before editing.`,
  ].join('\n');
}

function linesSelectionSegment(
  startLine: number,
  endLine: number,
  safeDocPath: string,
  route: BrainReadRoute,
): string {
  const range = startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`;
  return `The selected passage is ${range} of @${safeDocPath}. Read it from @${safeDocPath} ${readRouteFor(route)} before editing.`;
}

export function composeThreadCreatePrompt(
  description: string,
  mentions: readonly string[],
): string {
  return [description.trim(), mentionsSegment(mentions)].filter((part) => part !== '').join('\n\n');
}

function mentionsSegment(mentions: readonly string[]): string {
  const safe = mentions.map((m) => sanitizePathForAtMention(m)).filter((m) => m !== '');
  if (safe.length === 0) return '';
  return ['Also reference:', '', ...safe.map((p) => `@${p}`)].join('\n');
}

function scopeLead(input: AssembleHandoffPromptInput): string {
  if (input.scope === 'doc') {
    return `Let's work on @${sanitizePathForAtMention(input.docRelativePath)} using OpenKnowledge.`;
  }
  if (input.scope === 'folder') {
    return `Let's work on the @${sanitizePathForAtMention(input.folderRelativePath)} folder using OpenKnowledge.`;
  }
  return `Let's work on this brain using OpenKnowledge.`;
}

function composeAssembledBlocks(
  lead: string,
  instruction: string,
  selectionSegment: string,
  mentionBlock: string,
): string {
  const trimmedInstruction = instruction.trim();
  const hasBody = trimmedInstruction !== '' || selectionSegment !== '' || mentionBlock !== '';
  if (!hasBody) {
    return lead;
  }
  const blocks: string[] = [lead];
  if (trimmedInstruction !== '') blocks.push(blockquote(trimmedInstruction));
  if (selectionSegment !== '') blocks.push(selectionSegment);
  if (mentionBlock !== '') blocks.push(mentionBlock);
  return blocks.join('\n\n');
}

function selectionSegmentFor(
  selection: ComposeSelection,
  lead: string,
  safeDocPath: string,
  mentionBlock: string,
  target: HandoffTarget,
  transport: PromptTransport,
  route: BrainReadRoute,
): string {
  if (selection.kind === 'lines') {
    return linesSelectionSegment(selection.startLine, selection.endLine, safeDocPath, route);
  }
  if (selection.kind === 'anchor') {
    return locusSelectionSegment(selection.markdown, safeDocPath, route);
  }
  const inlineSegment = inlineSelectionSegment(selection.markdown);
  const inlineWithoutInstruction = composeAssembledBlocks(lead, '', inlineSegment, mentionBlock);
  return promptTransportLength(inlineWithoutInstruction, target, transport) <=
    transportBudget(transport, INLINE_PROMPT_ENCODED_BUDGET)
    ? inlineSegment
    : locusSelectionSegment(selection.markdown, safeDocPath, route);
}

function assembleDocSelectionPrompt(
  input: AssembleDocScopeInput,
  selection: ComposeSelection,
  mentionBlock: string,
): string {
  const { target } = input;
  const transport = input.transport ?? 'url';
  const safeDocPath = sanitizePathForAtMention(input.docRelativePath);
  const lead = `Let's work on @${safeDocPath} using OpenKnowledge.`;
  const selectionSegment = selectionSegmentFor(
    selection,
    lead,
    safeDocPath,
    mentionBlock,
    target,
    transport,
    input.route ?? MCP_ROUTE,
  );
  const fittedInstruction = fitInstructionToBudget(
    input.instruction,
    target,
    (instr) => composeAssembledBlocks(lead, instr, selectionSegment, mentionBlock),
    transport,
  );
  return composeAssembledBlocks(lead, fittedInstruction, selectionSegment, mentionBlock);
}

export function assembleHandoffPrompt(input: AssembleHandoffPromptInput): string {
  const { target } = input;
  const mentionBlock = mentionsSegment(input.mentions);

  if (input.scope === 'doc' && input.selection !== undefined) {
    return assembleDocSelectionPrompt(input, input.selection, mentionBlock);
  }

  const lead = scopeLead(input);
  const fittedInstruction = fitInstructionToBudget(
    input.instruction,
    target,
    (instr) => composeAssembledBlocks(lead, instr, '', mentionBlock),
    input.transport ?? 'url',
  );
  return composeAssembledBlocks(lead, fittedInstruction, '', mentionBlock);
}

export function composeAskBrainPrompt(
  instruction: string,
  target: HandoffTarget,
  transport: PromptTransport = 'url',
): string {
  return assembleHandoffPrompt({
    scope: 'project',
    instruction,
    mentions: [],
    target,
    transport,
  });
}

export interface CommentRequestMessage {
  readonly author: string | null;
  readonly body: string;
}

export type CommentRequestPassage =
  | { readonly kind: 'current'; readonly text: string }
  | { readonly kind: 'lost' }
  | { readonly kind: 'none' }
  | { readonly kind: 'unread' };

export interface CommentRequestPromptInput {
  readonly threadId: string;
  readonly docTitle: string;
  readonly docLink: string | null;
  readonly request: CommentRequestMessage;
  readonly earlier: readonly CommentRequestMessage[];
  readonly passage: CommentRequestPassage;
}

const COMMENT_REQUEST_PASSAGE_MAX_LENGTH = 1000;

function commentAuthor(message: CommentRequestMessage): string {
  return message.author ?? 'Someone';
}

function boundedPassage(text: string): string {
  const characters = Array.from(text);
  if (characters.length <= COMMENT_REQUEST_PASSAGE_MAX_LENGTH) return text;
  return `${characters.slice(0, COMMENT_REQUEST_PASSAGE_MAX_LENGTH).join('').trimEnd()}…`;
}

function commentRequestPassage(passage: CommentRequestPassage): string {
  switch (passage.kind) {
    case 'current':
      return ['The comment is on this passage:', '', blockquote(boundedPassage(passage.text))].join(
        '\n',
      );
    case 'lost':
      return 'The passage the thread was about is no longer in the document.';
    case 'none':
      return 'The thread is about the whole document, not a passage.';
    case 'unread':
      return 'Read the passage the thread is about with the comments tool’s `get` action.';
  }
}

export function composeCommentRequestPrompt(input: CommentRequestPromptInput): string {
  const threadId = sanitizePathForPrompt(input.threadId);
  const docTitle = `"${sanitizePathForPrompt(input.docTitle)}"`;
  const where = input.docLink === null ? docTitle : `${docTitle} (${input.docLink})`;
  const lines: string[] = [
    `${commentAuthor(input.request)} asked you in a comment on ${where}:`,
    '',
    blockquote(input.request.body.trim()),
    '',
    commentRequestPassage(input.passage),
  ];
  if (input.earlier.length > 0) {
    lines.push(
      '',
      'Earlier in the thread:',
      '',
      input.earlier
        .map((message) => blockquote(`${commentAuthor(message)}: ${message.body.trim()}`))
        .join('\n>\n'),
    );
  }
  lines.push(
    '',
    `When you finish, if you changed something or need an answer, reply in the thread with the comments tool’s \`create_message\` action (threadId \`${threadId}\`). If the message needs no action, such as a thank-you, don’t reply.`,
  );
  return lines.join('\n');
}
