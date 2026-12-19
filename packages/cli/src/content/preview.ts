import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { currentCliCommandName, currentSetUpCommand } from '@inkeep/openknowledge-core';
import { brainSettingsFilePath, inspectBrainSettingsPath } from '@inkeep/openknowledge-core/server';
import { createContentFilter } from '@inkeep/openknowledge-server/cli-support';

interface PreviewOptions {
  projectDir: string;
  contentDir: string;
  sampleCap?: number;
}

export interface PreviewResult {
  totalCount: number;
  sample: string[];
  contentDir: string;
  warnings: string[];
}

const DEFAULT_SAMPLE_CAP = 5;

export function previewContent(opts: PreviewOptions): PreviewResult {
  const { projectDir: brainDir, contentDir, sampleCap = DEFAULT_SAMPLE_CAP } = opts;
  const warnings: string[] = [];
  const files: string[] = [];

  try {
    lstatSync(contentDir);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      totalCount: 0,
      sample: [],
      contentDir,
      warnings: [`cannot access content directory ${contentDir}: ${msg}`],
    };
  }

  let filter: ReturnType<typeof createContentFilter>;
  try {
    filter = createContentFilter({
      projectDir: brainDir,
      contentDir,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      totalCount: 0,
      sample: [],
      contentDir,
      warnings: [msg],
    };
  }

  function walk(dir: string): void {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      warnings.push(`could not read directory ${relative(contentDir, dir) || '.'}: ${msg}`);
      return;
    }

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);

      if (entry.isSymbolicLink()) {
        let canonical: string;
        try {
          canonical = realpathSync(fullPath);
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ELOOP') {
            warnings.push(`broken or cyclic symlink: ${relative(contentDir, fullPath)}`);
          } else {
            warnings.push(
              `cannot resolve symlink ${relative(contentDir, fullPath)}: ${code ?? 'unknown error'}`,
            );
          }
          continue;
        }
        let resolved: ReturnType<typeof statSync>;
        try {
          resolved = statSync(canonical);
        } catch {
          continue;
        }
        if (resolved.isDirectory()) {
          const relPath = relative(contentDir, fullPath);
          if (filter.isDirExcluded(relPath, { symbolicLink: true })) continue;
          walk(fullPath);
        } else if (resolved.isFile()) {
          const relPath = relative(contentDir, fullPath);
          if (filter.isExcluded(relPath)) continue;
          files.push(relPath);
        }
      } else if (entry.isDirectory()) {
        const relPath = relative(contentDir, fullPath);
        if (filter.isDirExcluded(relPath)) continue;
        walk(fullPath);
      } else if (entry.isFile()) {
        const relPath = relative(contentDir, fullPath);
        if (filter.isExcluded(relPath)) continue;
        files.push(relPath);
      }
    }
  }

  walk(contentDir);

  return {
    totalCount: files.length,
    sample: files.slice(0, sampleCap),
    contentDir,
    warnings,
  };
}

export function formatPreviewBlock(result: PreviewResult, cwd: string): string {
  const lines: string[] = [];
  const rel = relative(cwd, result.contentDir);
  const displayDir = rel === '' ? './' : `./${rel}`;

  lines.push('Content:');
  lines.push(`  Found ${result.totalCount} markdown files in ${displayDir}`);

  if (result.sample.length > 0) {
    const sampleStr = result.sample.join(', ');
    const suffix = result.totalCount > result.sample.length ? ', \u2026' : '';
    lines.push(`  Sample: ${sampleStr}${suffix}`);
  }

  if (result.warnings.length > 0) {
    for (const w of result.warnings) {
      lines.push(`  Warning: ${w}`);
    }
  }

  lines.push('');
  const configPath = brainSettingsFilePath(cwd);
  if (inspectBrainSettingsPath(configPath) !== 'missing') {
    lines.push(
      '  To leave files out, list them in .gitignore (Git also ignores them unless already tracked).',
    );
  } else {
    lines.push(`  Run \`${currentSetUpCommand()}\` to scaffold config.`);
  }

  lines.push('');
  lines.push(`  Re-check anytime: ${currentCliCommandName()} preview`);

  return lines.join('\n');
}
