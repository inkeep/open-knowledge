import {
  BrokenLinkSchema,
  BrokenLinkSuppressionSchema,
} from '@inkeep/openknowledge-core/brain-tool-schemas';
import { OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import { BrainRequestRefusalSchema, warningsField } from '@inkeep/openknowledge-core/public-api';
import { DOCUMENT_VERSION_RE } from '@inkeep/openknowledge-core/schemas/api';
import { z } from 'zod';
import { execReceiptOutput, portableInput } from '../shared/open-output.ts';
import {
  brainArg,
  brainSkillsField,
  cwdArg,
  FilePath,
  summaryArg,
  type ToolError,
  toolErrorSchema,
} from '../shared/schemas.ts';
import { LEGACY_EXEC_NAME } from './exec-enrichment.ts';

const DESCRIPTION = [
  'OpenKnowledge filesystem: bash for text files.',
  '',
  'Read: cat, head, tail, ls, grep, find, rg, jq, awk. Write: cat >, tee, >>, sed -i, mkdir, cp, mv, rm (to `trash` if kept), touch. Partial edits: sed -i; heredocs: whole files.',
  '',
  'Results:',
  '- Shell: `wrote` landed; `unchanged` had no effect. Refused writes land nothing even at exit 0. Nonzero exits can keep writes.',
  '- No forwarded receipt: `error.data.appliedNothing` true proves no write. Else read before retrying.',
  '- `duplicateOf`: already ran here; `changedSince` files changed since; `rerun: true` overwrites them.',
  '- `advisories`: links, diagrams, JSX props. `mv` relinks moved pages/uploads (in `wrote`); pages it cannot relink get `move_links_skipped`; past the link cap or on lost access, pages move unrelinked (`warnings`). `enrichedPaths`: page title/frontmatter, versions, backlinks, comments.',
  '- `brainSkills`: skills saved in this brain; when the user asks to use one, `cat` its `path`.',
  '',
  'Limits:',
  '- Rewrites use `base` from an earlier read, or an exec read within 5 minutes without a restart. Removing unread text refuses `overwrite-unread`. After appending, read it again in this command before replacing it; an older `base` cannot authorize the newer version.',
  '- Over 512 KiB output or 8 MiB pipes/redirects: `output-too-large`.',
  '- Results hold `stdout` twice: under a 100 KB result cap, read about 40 KB at a time.',
  '- `ln -s` works. Binary writes, hard links, network, python3, node and tar are unavailable.',
  '- .md/.mdx rejects C0 except TAB/LF/CR. NUL: binary-unsupported; others: invalid-markdown-content. Appends check added text; other writes (sed -i) check the full file. Offsets count file text. Remove/escape new text; remove retained C0 only if asked and owner permits, keeping raw newlines. A stale read after a `wrote` repair is unknown, not failure; do not replay.',
  '- Quote *, ? and [...] to pass them literally.',
  '- $OK_AGENT/$OK_SESSION: your agent and connection.',
  '',
  'Pass `summary` for a meaningful change; it becomes a timeline bullet.',
].join('\n');

const inputShape = {
  command: z
    .string()
    .min(1)
    .describe(
      'A bash command against the brain. Reads and writes. Brain files are not executable; run a shell script by passing its path to `bash`. Pipes, `&&`, and ' +
        'redirection are supported. Paths resolve relative to `cwd` (default: the brain ' +
        'root); nothing outside the brain is reachable. Text files only; binary writes are refused. ' +
        `${OPENKNOWLEDGE_DIR}/ paths are reserved. ` +
        'Run `components` to list the components that a page can use. Run `components <Name>` for the props and an example of one.',
    ),
  stdin: z
    .string()
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stdin must reject NUL before execution.
    .regex(/^[^\u0000\uD800-\uDFFF]*$/u, 'stdin must be well-formed Unicode text without NUL.')
    .optional()
    .describe('Text supplied to the command on standard input. An empty string supplies EOF.'),
  summary: summaryArg,
  rerun: z
    .boolean()
    .optional()
    .describe(
      'Only after a result with `duplicateOf`: set true to apply that exact command a second ' +
        'time on purpose. Never set it pre-emptively.',
    ),
  advise: z
    .boolean()
    .optional()
    .describe(
      'Also check the links, diagrams and component props of files this command READ. Off by default.',
    ),
  base: z
    .record(z.string(), z.string().regex(DOCUMENT_VERSION_RE))
    .optional()
    .describe(
      "The `version` of each file you read earlier, from that read's `enrichedPaths`, keyed by path. " +
        'A rewrite merges with edits since that version. Appends start from the file’s current version; if it is newer than this base, a following replacement must read the appended file in the same command. ' +
        'A version is `<id>.<n>`, as an `exec` read reports it and as `versions` lists recorded edits. ' +
        'At most 10,000 entries, each path at most 4096 characters as written, not counting a leading `/brain/`, and each version at most 256. ' +
        'An entry outside the brain or a longer input refuses the command with `invalid-arguments`; a version that is not `<id>.<n>` fails input validation instead.',
    ),
  attachImages: z
    .boolean()
    .optional()
    .describe(
      'Set false to get no image content blocks; `filesRead` still lists every binary file. ' +
        'By default a command that changed nothing returns up to 4 named images of at most ' +
        '100 KiB each as images.',
    ),
  cwd: cwdArg,
  brain: brainArg,
};

const outputShape = {
  stdout: z
    .string()
    .describe(
      'Shell output as printed, except that an error line about an uploaded file the shell could not read ' +
        'ends with the reason (binary, upload not finished, upload stopped, could not be read). ' +
        'A shell error receipt carries `""`.',
    ),
  stderr: z
    .string()
    .optional()
    .describe('Shell error output, with the same upload reasons as `stdout`.'),
  exitCode: z
    .number()
    .int()
    .describe(
      'Exit status in the shell receipt. A refused write can have a zero shell exit status.',
    ),
  cwd: z.string(),
  enrichedPaths: z
    .array(
      z.object({
        path: FilePath,
        [LEGACY_EXEC_NAME]: z.string().nullable(),
        version: z
          .string()
          .optional()
          .describe(
            'The version after this command: the one it wrote, else the one you read. Pass it in `base` when you rewrite this file in a later call.',
          ),
        title: z.string().optional(),
        frontmatter: z.record(z.string(), z.unknown()).optional(),
        backlinkCount: z
          .number()
          .int()
          .optional()
          .describe(
            'Documents that link here, as of their last indexed version, for the first 10 pages, code, config, text or diagram files read. Absent while the link index is still being built or when the lookup fails; absent does not mean zero.',
          ),
        backlinks: z
          .array(FilePath)
          .optional()
          .describe('Up to 5 of the documents counted in `backlinkCount`. Absent with it.'),
        commentCount: z
          .number()
          .int()
          .optional()
          .describe(
            'Open comment threads you can read. Present for the first 10 pages, code, config, text or diagram files read, where the brain has comments. Absent without comment authority; absent does not mean zero.',
          ),
      }),
    )
    .describe(
      'Metadata for every file the command read, as the file stands after the command, so a file it also wrote or moved shows its new path, name and version. A file it then deleted keeps the path and version you read. `title` and `frontmatter` are present only for Markdown pages; backlinks and comment counts cover pages and editable text documents. Enrichment is conditional, never gating. ' +
        'Last-edit attribution is not available in this brain. A shell error receipt carries `[]`.',
    ),
  wrote: z
    .array(
      z.object({
        path: FilePath,
        op: z.enum(['create', 'update', 'delete', 'rename', 'mkdir']),
        from: FilePath.optional().describe('Present on rename.'),
        bytes: z.number().int().optional(),
        kind: z
          .enum(['asset'])
          .optional()
          .describe(
            '`asset` on entries for an uploaded file such as an image; absent for pages and text documents.',
          ),
        url: z
          .string()
          .optional()
          .describe(
            "Cloud brains only: the page's signed-in browser address, on `create`, `update` and `rename` of a page or text document. Give this to a person instead of building a link; opening it still checks their access. Absent in a brain on this computer, and when the brain's address could not be looked up in time, though the write still landed: then give the brain and the page's path, never a link you built.",
          ),
      }),
    )
    .describe(
      'Every store mutation in the shell receipt, in order. Empty for a ' +
        'read-only or duplicate command and in a shell error receipt. The only record of what a compound command touched. A ' +
        'move across mounts is reported as `delete` plus `create`.',
    ),
  unchanged: z
    .array(
      z.object({
        path: FilePath,
        op: z
          .string()
          .describe(
            "e.g. 'update' (a `sed -i` with no match), 'chmod' (exec never changes a file's executable bit), 'utimes'.",
          ),
      }),
    )
    .describe(
      'Attempted writes that changed nothing. Present in every shell receipt, empty on a shell error. ' +
        'Distinguishes "nothing was attempted" from "attempted, no effect".',
    ),
  filesRead: z
    .array(
      z.object({
        path: FilePath,
        type: z.string().describe('Media type, e.g. `image/png`.'),
        size: z.number().int().describe('Bytes.'),
        link: z
          .string()
          .optional()
          .describe(
            'Cloud brains only: a download link for the file, valid for at most 15 minutes. Anyone holding it can ' +
              'fetch the file without signing in, so do not share it. Absent in a brain on this computer, and when ' +
              'a link could not be made (a `file_not_delivered` warning says so).',
          ),
      }),
    )
    .optional()
    .describe(
      'Binary files (images, PDFs and other non-text files) this command named directly and ' +
        'tried to read. The shell got none of their bytes. Absent when there are none; files ' +
        'reached through a glob or a recursive search are not listed.',
    ),
  duplicateOf: z
    .object({
      committedAt: z.string(),
      files: z.number().int(),
      changedSince: z
        .number()
        .int()
        .optional()
        .describe('Files from that run edited since. `rerun: true` would overwrite those edits.'),
    })
    .optional()
    .describe(
      'Present when the command was NOT run because this connection committed the identical ' +
        'command moments ago, so that earlier call already applied the change; `committedAt` ' +
        'says when. Pass `rerun: true` only to apply it a second time on purpose.',
    ),
  advisories: z
    .array(
      z.object({
        path: FilePath,
        warnings: warningsField,
        brokenLinks: z
          .array(BrokenLinkSchema)
          .describe('`[]` means every link resolves, unless `brokenLinkSuppression` is present.'),
        brokenLinkSuppression: BrokenLinkSuppressionSchema.optional(),
      }),
    )
    .describe(
      'Post-write validation for every path this command committed (and every path read, when ' +
        '`advise`). Report only: these never block or undo a committed write. `content_divergence` ' +
        'and `disk_edit_reconciled` mean re-read before editing again. A shell error receipt carries `[]`.',
    ),
  warnings: warningsField.describe(
    'What went partly wrong on this command or is worth knowing, in order, as `{ code, detail }` entries: switch on `code`, never on the English `detail`. Left out when there is nothing to report, so a missing key means no warnings; never empty. A brain near or at its storage capacity adds `capacity_near_full` or `capacity_full` last, with the figures in `detail`, on every write until the state clears; a storage-full refusal carries the figures in `error.data.capacity` instead.',
  ),
  brainSkills: brainSkillsField,
  error: toolErrorSchema
    .extend({
      data: z
        .looseObject({
          retryAfterSeconds: BrainRequestRefusalSchema.shape.retryAfterSeconds,
          appliedNothing: z
            .boolean()
            .optional()
            .describe(
              'In a forwarding error, true proves the call applied nothing. If false or absent, read the target before retrying the write.',
            ),
        })
        .optional()
        .meta({
          description:
            'Exec error details, including capacity on a storage-full refusal or evidence of non-application on a forwarding error.',
          propertyNames: { type: 'string' },
        }),
    })
    .optional(),
};

export type ExecToolResult = Omit<z.input<z.ZodObject<typeof outputShape>>, 'error'> & {
  readonly error?: ToolError | undefined;
};
export const execToolConfig = {
  description: DESCRIPTION,
  inputSchema: portableInput(z.object(inputShape)),
  outputSchema: execReceiptOutput(z.object(outputShape)),
  annotations: {
    title: 'Brain File Commands',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
};
