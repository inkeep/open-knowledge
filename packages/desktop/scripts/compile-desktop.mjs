import { checkedBuild, desktopBuildInputs, verifyDesktopBuild } from './desktop-build-config.ts';

const [, , intent, command, entry] = process.argv;
if (
  entry !== undefined &&
  !['dev', 'build:dir', 'build:desktop', 'build:mac:unsigned'].includes(entry)
)
  throw new Error('Invalid desktop build entry.');
if (intent !== 'official' && intent !== 'self') throw new Error('Choose official or self.');
if (command === 'verify') {
  verifyDesktopBuild(intent, process.env);
} else {
  if (command !== 'serve' && command !== 'build') throw new Error('Choose serve or build.');
  checkedBuild(intent, desktopBuildInputs(command, intent, process.env), '0'.repeat(64), entry);
  const { build, createServer } = await import('electron-vite');
  const options = intent === 'self' ? { mode: 'oss' } : {};
  if (command === 'serve')
    await createServer({ ...options, build: { watch: {} } }, { rendererOnly: false });
  else {
    await build(options);
    verifyDesktopBuild(intent, process.env);
  }
}
