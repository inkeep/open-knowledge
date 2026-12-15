import { declares } from './read-declarations-match.ts';

export type GeneratedFiles = {
  readonly producer: string;
  readonly sources: readonly string[];
  readonly outputs: readonly string[];
};

export const GENERATED_FILES: readonly GeneratedFiles[] = [
  {
    producer: 'packages/app/scripts/compile-i18n-catalogs.ts',
    sources: [
      'packages/app/src/locales/*/messages.po',
      'packages/app/lingui.config.ts',
      'packages/app/scripts/compile-i18n-catalogs.ts',
    ],
    outputs: ['packages/app/src/locales/*/messages.json'],
  },
  {
    producer: 'packages/app/scripts/generate-route-tree.ts',
    sources: [
      'packages/app/src/routes/**',
      'packages/app/vite.routes.ts',
      'packages/app/scripts/generate-route-tree.ts',
    ],
    outputs: ['packages/app/src/routeTree.gen.ts'],
  },
];

export function isGeneratedOutput(path: string): boolean {
  return GENERATED_FILES.some((entry) => declares({ include: entry.outputs }, path));
}

export function generatedFrom(path: string): readonly GeneratedFiles[] {
  return GENERATED_FILES.filter((entry) => declares({ include: entry.sources }, path));
}
