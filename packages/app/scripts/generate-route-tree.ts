import { fileURLToPath } from 'node:url';
import { Generator, getConfig } from '@tanstack/router-generator';
import { routeTreeConfig } from '../vite.routes.ts';

const appRoot = fileURLToPath(new URL('..', import.meta.url));

async function generateRouteTree(): Promise<void> {
  await new Generator({
    config: getConfig(routeTreeConfig(appRoot), appRoot),
    root: appRoot,
  }).run();
}

async function main(argv: readonly string[]): Promise<number> {
  const bestEffort = argv.includes('--best-effort');
  try {
    await generateRouteTree();
    return 0;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (!bestEffort) {
      console.error(reason);
      return 1;
    }
    console.warn(
      `warning: could not generate the route tree now; the app build, typecheck and dev server generate it before they read it: ${reason}`,
    );
    return 0;
  }
}

process.exitCode = await main(process.argv.slice(2));
