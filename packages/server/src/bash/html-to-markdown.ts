import { Buffer } from 'node:buffer';
import {
  HTML_MAX_CODE_UNITS,
  HtmlConversionLimitError,
  HtmlPayloadTooLargeError,
  htmlToMdast,
  mdastToMarkdown,
} from '@inkeep/openknowledge-core/html-to-markdown';
import type { Command, ExecResult } from 'just-bash/browser';
import type { RefusalLog } from './refusals.ts';

interface ConversionBudget {
  readonly refusals: RefusalLog;
  readonly maxOutputBytes: number;
}

export function convertHtmlToMarkdown(html: string, budget?: ConversionBudget): ExecResult {
  try {
    return {
      stdout: mdastToMarkdown(
        htmlToMdast(html, { bounded: budget !== undefined }),
        budget?.maxOutputBytes,
      ),
      stdoutKind: 'text',
      stderr: '',
      exitCode: 0,
    };
  } catch (error) {
    if (error instanceof HtmlConversionLimitError && budget) {
      budget.refusals.refuse('exec-budget-exceeded', 'html-to-markdown', '', error.message);
      return {
        stdout: '',
        stderr: `html-to-markdown: Exceeded the limit of ${error.message}. Split the document into sections.\n`,
        exitCode: 1,
      };
    }
    const message =
      error instanceof HtmlPayloadTooLargeError
        ? `HTML exceeds the ${HTML_MAX_CODE_UNITS} UTF-16-code-unit (5 Mi) converter limit.`
        : 'HTML conversion failed.';
    return { stdout: '', stderr: `html-to-markdown: ${message}\n`, exitCode: 1 };
  }
}

export function createHtmlToMarkdownCommand(refusals: RefusalLog, maxOutputBytes: number): Command {
  return {
    name: 'html-to-markdown',
    async execute(args, context) {
      if (args.length === 1 && args[0] === '--help') {
        return {
          stdout: 'html-to-markdown reads HTML from stdin and writes editor Markdown.\n',
          stderr: '',
          exitCode: 0,
        };
      }
      if (args.length > 0) {
        return {
          stdout: '',
          stderr: 'html-to-markdown reads stdin; redirect a file with < file.html.\n',
          exitCode: 2,
        };
      }
      return convertHtmlToMarkdown(Buffer.from(String(context.stdin), 'latin1').toString('utf8'), {
        refusals,
        maxOutputBytes,
      });
    },
  };
}
