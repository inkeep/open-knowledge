import { defineCloudStateDirectoryTests } from './cloud-state-directories.test-helper.ts';

const creatorModule = new URL('./cloud-state-creators.test-helper.ts', import.meta.url).href;

const creators = [
  'skill state lock and file',
  'skill installation event',
  'ACP registry cache',
  'managed runtime staging',
  'agent binary staging',
  'ACP thread persistence',
  'skill placement ledger',
  'retained skill move ledger',
  'external skill first-write backup',
  'plugin skill baselines',
  'project skills lock',
  'replaced skill asset backup',
  'npx installed-package record',
  'cached npx installed-package record',
  'project skill staging wrapper',
  'agent project startup',
  'agent project CLI bin',
  'agent project workbench',
  'agent project skill mirror',
  'agent session skill snapshot',
];

defineCloudStateDirectoryTests(
  creators.map((name) => ({
    name,
    source: creatorModule,
    initialize: `await producer.runCloudStateCreator(${JSON.stringify(name)}, home)`,
    directories: [''],
  })),
);
