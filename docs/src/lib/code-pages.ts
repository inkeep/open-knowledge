import {
  ERROR_NAMES,
  type ErrorName,
  isErrorName,
  PROBLEM_TYPE_PREFIX,
} from '@inkeep/openknowledge-core/public-api/errors/names';
import {
  WARNING_CODE_MEANINGS,
  WARNING_CODES,
} from '@inkeep/openknowledge-core/public-api/warning-codes';
import type { icons } from 'lucide-react';

const ERRORS_PAGE_PATH = '/docs/errors';
const WARNINGS_PAGE_PATH = '/docs/warnings';

const API_REFERENCE_URL = 'https://app.openknowledge.com/v1/docs';

export interface CodePage {
  readonly path: string;
  readonly file: string;
  readonly content: string;
}

interface Section {
  readonly heading: string;
  readonly paragraphs: readonly string[];
}

function mdxSafe(markdown: string): string {
  return markdown.replace(/[{}<>]/g, '\\$&');
}

function meaningSentence(meaning: string): string {
  return `${meaning.charAt(0).toUpperCase()}${meaning.slice(1)}.`;
}

function codePage(
  path: string,
  title: string,
  icon: keyof typeof icons,
  description: string,
  intro: readonly string[],
  sections: readonly Section[],
): CodePage {
  const body = sections.map(({ heading, paragraphs }) =>
    [`## ${heading}`, ...paragraphs].join('\n\n'),
  );
  const content = [
    '---',
    `title: ${JSON.stringify(title)}`,
    `icon: Lu${icon}`,
    `description: ${JSON.stringify(description)}`,
    '---',
    '',
    intro.join('\n\n'),
    '',
    body.join('\n\n'),
  ].join('\n');
  return { path, file: `${path.slice('/docs/'.length)}.mdx`, content: `${content}\n` };
}

export function errorsPage(): CodePage {
  const names: ErrorName[] = Object.keys(ERROR_NAMES).filter(isErrorName).toSorted();
  return codePage(
    ERRORS_PAGE_PATH,
    'Errors',
    'CircleX',
    'Every error name OpenKnowledge reports, and what each one means.',
    [
      'When OpenKnowledge refuses a request or a call fails, it names the cause with one of the names on this page.',
      [
        `- Every \`/v1\` API error uses \`application/json\` (\`{ code, message, data }\`), file transfers and downloads included. One with no \`data.type\` gives the name in \`code\`, in upper case with underscores, such as \`PLAN_LIMIT\` for \`plan-limit\`.`,
        `- A \`/v1\` API error whose \`code\` names the HTTP error, such as \`NOT_FOUND\` or \`FORBIDDEN\`, carries \`data.type\`, and the name follows \`${PROBLEM_TYPE_PREFIX}\` there, such as \`${PROBLEM_TYPE_PREFIX}document-not-found\`. The [API reference](${API_REFERENCE_URL}) shows which codes each operation answers with.`,
        `- For a non-\`/v1\` HTTP error sent as \`application/problem+json\`, such as from an \`/api/*\` route or a pre-MCP boundary refusal, read the error name from the top-level \`type\` field after \`${PROBLEM_TYPE_PREFIX}\`, such as \`${PROBLEM_TYPE_PREFIX}invalid-request\`.`,
        "- The CLI and the MCP tools report the name as the error's `code`. A few names, such as `api-unreachable`, come only from the CLI or an MCP tool, when the API could not be reached or did not answer.",
      ].join('\n'),
      `Each name has its own section, so \`${ERRORS_PAGE_PATH}#plan-limit\` opens the one for \`plan-limit\`. Later releases can add names. Handle an API error you do not know by its HTTP status, and retry it only when the response includes \`Retry-After\`, after the delay it gives. Handle a CLI or MCP error you do not know by its \`retryable\` and message.`,
    ],
    names.map((name) => ({
      heading: name,
      paragraphs: [mdxSafe(ERROR_NAMES[name]), `Problem type: \`${PROBLEM_TYPE_PREFIX}${name}\``],
    })),
  );
}

export function warningsPage(): CodePage {
  const codes = WARNING_CODES.toSorted();
  return codePage(
    WARNINGS_PAGE_PATH,
    'Warnings',
    'TriangleAlert',
    'Every warning code the OpenKnowledge API reports, and what each one means.',
    [
      "When something about a call went partly wrong or is worth knowing, the OpenKnowledge API reports a warning: an entry in the reply's `warnings` array, with a `code` from this page and a `detail` sentence about that occurrence. A reply with nothing to report leaves `warnings` out. The OpenKnowledge MCP server's `exec` and `upload` tools report warnings in this shape too.",
      'Branch on `code`. `detail` is written for people and its wording can change, so show it rather than parse it.',
      `Each code has its own section, so \`${WARNINGS_PAGE_PATH}#skill_copy_kept\` opens the one for \`skill_copy_kept\`. Later releases can add codes, so show \`detail\` for a code you do not know. The [API reference](${API_REFERENCE_URL}) shows which operations report warnings.`,
    ],
    codes.map((code) => ({
      heading: code,
      paragraphs: [mdxSafe(meaningSentence(WARNING_CODE_MEANINGS[code]))],
    })),
  );
}

export function codePages(): CodePage[] {
  return [errorsPage(), warningsPage()];
}
