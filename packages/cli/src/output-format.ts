import { type Command, Option } from 'commander';

export type OutputFormat = 'text' | 'json';

const OUTPUT_FORMATS: readonly OutputFormat[] = ['text', 'json'];

export interface OutputFormatOptions {
  readonly json?: unknown;
  readonly format?: unknown;
}

export function addOutputFormatOptions<T extends Command>(
  command: T,
  jsonDescription = 'Print JSON instead of text.',
): T {
  command
    .option('--json', jsonDescription)
    .addOption(new Option('--format <format>').choices(OUTPUT_FORMATS).hideHelp());
  return command;
}

export function outputFormat(options: OutputFormatOptions): OutputFormat {
  return options.json === true || options.format === 'json' ? 'json' : 'text';
}
