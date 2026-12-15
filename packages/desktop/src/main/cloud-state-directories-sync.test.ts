import { defineCloudStateDirectoryTests } from './cloud-state-directories.test-helper.ts';

const creatorModule = new URL('./cloud-state-creators.test-helper.ts', import.meta.url).href;

const creators = [
  'named SQLite project creation',
  'daemon binding folder lock',
  'removed-document journal',
  'upload staging',
  'import progress journal',
  'named project metadata JSON',
  'daemon runner',
  'imported binding seed',
  'sync coordinator start',
  'retired binding replacement',
  'named SQLite database boot',
  'daemon trash recovery',
  'daemon trash text preservation',
];

defineCloudStateDirectoryTests(
  creators.map((name) => ({
    name,
    source: creatorModule,
    initialize: `await producer.runCloudStateCreator(${JSON.stringify(name)}, home)`,
    directories: [''],
  })),
);
