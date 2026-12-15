import { defineCloudStateDirectoryTests } from './cloud-state-directories.test-helper.ts';

const producers = [
  {
    name: 'desktop logging',
    source: new URL('./desktop-logger.ts', import.meta.url).href,
    initialize: 'producer.getRootDesktopLogger()',
    directories: ['', 'logs'],
  },
  {
    name: 'CLI file logging',
    source: new URL('../../../server/src/file-logger.ts', import.meta.url).href,
    initialize: "producer.createFileLogger({ name: 'folder-mode' })",
    directories: ['', 'logs'],
  },
];

const creatorModule = new URL('./cloud-state-creators.test-helper.ts', import.meta.url).href;
const cliCreatorModule = new URL(
  '../../../cli/tests/support/cloud-state-cli-creators.test-helper.ts',
  import.meta.url,
).href;

const cliCreators = new Set([
  'default bug report bundle',
  'process diagnostics',
  'bundle diagnostics',
  'full report bundle output',
  'MCP file autostart lock directory',
]);

const creators = [
  'federated pointer',
  'project state folder record',
  'saved theme store lock and save',
  'displaced edit backup',
  'Cloud PATH shims and marker',
  'Cloud external project initialization',
  'gateway run-directory lock',
  'default bug report bundle',
  'MCP status marker',
  'Slidev plugin installer/failure record',
  'principal cache',
  'process diagnostics',
  'bundle diagnostics',
  'MCP file autostart lock directory',
  'full report bundle output',
  'server crash local artifact',
];

producers.push(
  ...creators.map((name) => {
    if (cliCreators.has(name)) {
      return {
        name,
        source: cliCreatorModule,
        initialize: `await producer.runCloudStateCliCreator(${JSON.stringify(name)}, home)`,
        directories: [''],
      };
    }
    return {
      name,
      source: creatorModule,
      initialize: `await producer.runCloudStateCreator(${JSON.stringify(name)}, home)`,
      directories: name === 'gateway run-directory lock' ? ['', 'run'] : [''],
    };
  }),
);

defineCloudStateDirectoryTests(producers);
