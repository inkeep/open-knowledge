import { Command } from 'commander';
import type { PreviewResult } from '../content/preview.ts';

export function previewCommand(): Command {
  return new Command('preview')
    .description('Show what content the watcher will track (read-only)')
    .action(async () => {
      const { previewContent, formatPreviewBlock } = await import('../content/preview.ts');
      const cwd = process.cwd();

      let result: PreviewResult;
      try {
        result = previewContent({
          projectDir: cwd,
          contentDir: cwd,
        });
      } catch (e) {
        console.error(`Content preview failed: ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 1;
        return;
      }

      process.stdout.write(`${formatPreviewBlock(result, cwd)}\n`);

      if (result.totalCount === 0 && result.warnings.length > 0) {
        process.exitCode = 1;
      }
    });
}
