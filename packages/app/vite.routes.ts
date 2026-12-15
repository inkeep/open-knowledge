import { join } from 'node:path';

export function routeTreeConfig(appRoot: string) {
  return {
    routesDirectory: join(appRoot, 'src/routes'),
    generatedRouteTree: join(appRoot, 'src/routeTree.gen.ts'),
    tmpDir: join(appRoot, 'node_modules/.tanstack/tmp'),
    quoteStyle: 'single',
    semicolons: true,
  } as const;
}
