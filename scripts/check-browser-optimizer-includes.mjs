import { fileURLToPath } from 'node:url';

async function main(args) {
  if (args.length && !(args.length === 1 && args[0] === '--write')) {
    console.error(`Unrecognized arguments: ${args.join(' ')}`);
    console.error('Usage: node scripts/check-browser-optimizer-includes.mjs [--write]');
    return 2;
  }

  let generator;
  try {
    generator = await import('../test-support/browser-renderer-includes.ts');
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'MODULE_NOT_FOUND') throw error;
    console.error('NOT-RUN: browser optimizer includes could not be checked:', error.message);
    return 2;
  }

  const app = fileURLToPath(new URL('../packages/app/', import.meta.url));
  const result = generator.updateBrowserRendererIncludes(app, args.length === 1);
  if (result.status === 0) console.log(result.message);
  else console.error(result.message);
  return result.status;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
