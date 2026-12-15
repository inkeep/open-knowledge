import { Buffer } from 'node:buffer';
import {
  HTML_MAX_CODE_UNITS,
  HtmlPayloadTooLargeError,
  htmlToMdast,
  mdastToMarkdown,
} from '@inkeep/openknowledge-core/html-to-markdown';
import type { Command, ExecResult } from 'just-bash/browser';

export function convertHtmlToMarkdown(html: string): ExecResult {
  try {
    return {
      stdout: mdastToMarkdown(htmlToMdast(html)),
      stdoutKind: 'text',
      stderr: '',
      exitCode: 0,
    };
  } catch (error) {
    const message =
      error instanceof HtmlPayloadTooLargeError
        ? `HTML exceeds the ${HTML_MAX_CODE_UNITS} UTF-16-code-unit (5 Mi) converter limit.`
        : 'HTML conversion failed.';
    return { stdout: '', stderr: `html-to-markdown: ${message}\n`, exitCode: 1 };
  }
}

export const htmlToMarkdownCommand: Command = {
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
    return convertHtmlToMarkdown(
      Buffer.from(context.stdin as unknown as string, 'latin1').toString('utf8'),
    );
  },
};
