export const REQUIRED_PACKAGES = ['pino', 'electron-updater', 'node-pty'];

export const REQUIRED_WORKSPACE_ENTRIES = {
  '@inkeep/openknowledge': 'dist/index.mjs',
  '@inkeep/openknowledge-core': 'dist/index.mjs',
  '@inkeep/openknowledge-server': 'dist/index.mjs',
  '@inkeep/openknowledge-daemon': 'dist/index.mjs',
  '@inkeep/openknowledge-local-brain': 'dist/index.mjs',
  '@inkeep/openknowledge-sqlite-storage': 'dist/brain-storage.mjs',
  '@inkeep/openknowledge-native-config': 'index.js',
};

function lookup(node, segments) {
  let current = node;
  for (const segment of segments) {
    const children = current?.files;
    if (children == null || !Object.hasOwn(children, segment)) return undefined;
    current = children[segment];
  }
  return current;
}

export function findMissingRequirements(header) {
  const top = header.files ?? {};
  const nodeModules = top.node_modules;
  if (nodeModules == null)
    return { nodeModulesMissing: true, missingPackages: [], missingEntries: [] };

  const packages = Object.keys(nodeModules.files ?? {});
  const missingPackages = REQUIRED_PACKAGES.filter((name) => !packages.includes(name));

  const missingEntries = [];
  for (const [name, entry] of Object.entries(REQUIRED_WORKSPACE_ENTRIES)) {
    const packageNode = lookup(nodeModules, name.split('/'));
    if (packageNode == null) {
      missingEntries.push(`${name} (package absent)`);
      continue;
    }
    const entryNode = lookup(packageNode, entry.split('/'));
    if (entryNode == null || entryNode.files != null) {
      missingEntries.push(`${name}/${entry} (package present, built entry missing)`);
    }
  }

  return { nodeModulesMissing: false, missingPackages, missingEntries };
}
