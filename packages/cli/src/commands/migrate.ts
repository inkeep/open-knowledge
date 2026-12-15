import { resolve } from 'node:path';
import { Command } from 'commander';
import {
  addOutputFormatOptions,
  type OutputFormatOptions,
  outputFormat,
} from '../output-format.ts';
import { escapeDisplayPath } from '../utils/escape-display-path.ts';
import {
  ALL_TRANSFORMS,
  applyPlan,
  buildPlan,
  type Plan,
  PlanRefusalError,
  type TransformId,
} from './migrate/notion/plan.ts';
import { formatReport, formatReportJson, hasExceptions } from './migrate/notion/report.ts';

export const MIGRATE_NOTION_EXIT = {
  unrecognized: 2,
  needsReview: 3,
  failed: 4,
} as const;

function parseTransformIds(csv: string): TransformId[] {
  const valid = new Set<string>(ALL_TRANSFORMS);
  return csv
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => {
      if (!valid.has(s)) {
        throw new Error(`Unknown transform "${s}". Valid transforms: ${ALL_TRANSFORMS.join(', ')}`);
      }
      return s as TransformId;
    });
}

function resolveSelected(only?: string, skip?: string): Set<TransformId> {
  let selected = new Set<TransformId>(ALL_TRANSFORMS);
  if (only) selected = new Set(parseTransformIds(only));
  if (skip) for (const id of parseTransformIds(skip)) selected.delete(id);
  return selected;
}

interface NotionOptions extends OutputFormatOptions {
  apply?: boolean;
  stripBase64?: boolean;
  removeCsv?: boolean;
  stripIds?: boolean;
  only?: string;
  skip?: string;
  force?: boolean;
}

export function migrateCommand(): Command {
  const migrate = new Command('migrate').description(
    'Migrate content from other tools into OpenKnowledge',
  );

  addOutputFormatOptions(migrate.command('notion [dir]'), 'print a machine-readable JSON report')
    .description('Clean up a Notion "Markdown & CSV" export in place (dry-run unless --apply)')
    .option(
      '--strip-ids',
      'remove trailing page IDs and flatten ID-only folders when names are unique (requires links)',
    )
    .option('--apply', 'write changes to disk (default: dry-run preview)')
    .option('--strip-base64', 'delete inline base64 images instead of extracting them to files')
    .option(
      '--remove-csv',
      'delete each "_all.csv" once its table page exists, unless a page or folder could not be read (destructive, requires tables and links)',
    )
    .option(
      '--only <transforms>',
      'run only these transforms (comma-separated: links,frontmatter,callouts,images,tables,split)',
    )
    .option('--skip <transforms>', 'skip these transforms (comma-separated)')
    .option('--force', 'run even if the directory is not detected as a Notion export')
    .addHelpText(
      'after',
      [
        '',
        'Exit codes:',
        '  0  Clean preview or apply',
        '  2  Unknown transform or no export markers (a prior --strip-ids can remove them)',
        '  3  Review the report, even if no files changed. An apply may have written files.',
        '  4  Could not plan or apply. After an interrupted apply, start with a fresh export copy.',
      ].join('\n'),
    )
    .action((dir: string | undefined, options: NotionOptions) => {
      const json = outputFormat(options) === 'json';
      const target = resolve(dir ?? process.cwd());

      let selected: Set<TransformId>;
      try {
        selected = resolveSelected(options.only, options.skip);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = MIGRATE_NOTION_EXIT.unrecognized;
        return;
      }

      let plan: Plan;
      try {
        plan = buildPlan(target, {
          selected,
          stripBase64: options.stripBase64 ?? false,
          removeCsv: options.removeCsv ?? false,
          stripIds: options.stripIds,
          force: options.force ?? false,
        });
      } catch (err) {
        if (!(err instanceof PlanRefusalError)) throw err;
        console.error(err.message);
        if (json) {
          console.log(
            JSON.stringify(
              {
                refused: true,
                reason: err.reason,
                dir: target,
                message: err.message,
                ...(err.paths.length > 0 ? { paths: err.paths } : {}),
              },
              null,
              2,
            ),
          );
        }
        process.exitCode = MIGRATE_NOTION_EXIT.failed;
        return;
      }
      const { report } = plan;

      if (!report.isNotionExport && !options.force) {
        const message =
          `No Notion export markers in ${escapeDisplayPath(target)}. ` +
          'A previous cleanup with --strip-ids may have removed them. Check the folder before using --force.';
        if (json) {
          console.log(
            JSON.stringify(
              { refused: true, reason: 'not-a-notion-export', dir: target, message },
              null,
              2,
            ),
          );
        } else console.error(message);
        process.exitCode = MIGRATE_NOTION_EXIT.unrecognized;
        return;
      }

      if (options.apply) {
        try {
          applyPlan(plan);
        } catch (err) {
          const message = `Failed to apply changes: ${err instanceof Error ? err.message : String(err)}. Check for partial changes before retrying on a fresh export copy.`;
          console.error(message);
          if (json)
            console.log(
              JSON.stringify(
                { applied: false, reason: 'apply-failed', dir: target, message },
                null,
                2,
              ),
            );
          process.exitCode = MIGRATE_NOTION_EXIT.failed;
          return;
        }
      }

      console.log(
        json
          ? formatReportJson(report, { applied: options.apply ?? false })
          : formatReport(report, { applied: options.apply ?? false, dir: target }),
      );

      if (hasExceptions(report)) process.exitCode = MIGRATE_NOTION_EXIT.needsReview;
    });

  return migrate;
}
