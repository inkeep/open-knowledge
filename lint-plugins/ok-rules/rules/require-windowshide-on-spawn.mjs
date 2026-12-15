import { docsUrl } from '../docs.mjs';

const URL = docsUrl('require-windowshide-on-spawn');

const MESSAGE = `child_process spawn without a hidden Windows console — wrap the options in \`withHiddenWindowsConsole(...)\` (from @inkeep/openknowledge-server) or add \`windowsHide: true\`. On Windows a console-less parent (MCP-spawned/detached OK server) flashes a terminal window on every spawn; the flag is a no-op on macOS/Linux, so add it unconditionally. macOS/Linux-only spawn, or a same-named wrapper (not node:child_process)? suppress with \`// oxlint-disable-next-line ok/require-windowshide-on-spawn -- <reason>\`. See ${URL}`;

const VALUE_MESSAGE = `child_process spawn without a hidden Windows console — its options set \`windowsHide\` to something other than \`true\`, so a console-less parent (MCP-spawned/detached OK server) flashes a terminal window on Windows. Set \`windowsHide: true\` or wrap the options in \`withHiddenWindowsConsole(...)\`. See ${URL}`;

const SPAWNERS = new Set([
  'spawn',
  'spawnSync',
  'execSync',
  'execFile',
  'execFileSync',
  'nodeSpawn',
  'execFileAsync',
]);

const CHILD_PROCESS_MODULES = new Set(['node:child_process', 'child_process']);
const CHILD_PROCESS_SPAWNERS = new Set([
  'spawn',
  'spawnSync',
  'execSync',
  'execFile',
  'execFileSync',
]);

function propertyName(property) {
  if (property.type !== 'Property' || property.computed) return null;
  if (property.key.type === 'Identifier') return property.key.name;
  return typeof property.key.value === 'string' ? property.key.value : null;
}

function setsWindowsHideOtherThanTrue(call) {
  return call.arguments.some(
    (argument) =>
      argument.type === 'ObjectExpression' &&
      argument.properties.some(
        (property) =>
          propertyName(property) === 'windowsHide' &&
          !(property.value.type === 'Literal' && property.value.value === true),
      ),
  );
}

function isPromisifyCall(node) {
  if (node?.type !== 'CallExpression') return false;
  const { callee } = node;
  return (
    (callee.type === 'Identifier' && callee.name === 'promisify') ||
    (callee.type === 'MemberExpression' &&
      !callee.computed &&
      callee.property.type === 'Identifier' &&
      callee.property.name === 'promisify')
  );
}

export const requireWindowshideOnSpawn = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Every child_process spawn must hide the Windows console window.',
      url: URL,
    },
  },
  create(context) {
    const source = context.sourceCode;
    const spawners = new Set(SPAWNERS);
    const childProcessBindings = new Set();
    const promisified = [];
    const calls = [];
    return {
      ImportDeclaration(node) {
        if (!CHILD_PROCESS_MODULES.has(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (
            specifier.type === 'ImportSpecifier' &&
            CHILD_PROCESS_SPAWNERS.has(specifier.imported.name ?? specifier.imported.value)
          ) {
            childProcessBindings.add(specifier.local.name);
          }
        }
      },
      VariableDeclarator(node) {
        if (node.id.type !== 'Identifier' || !isPromisifyCall(node.init)) return;
        const [wrapped] = node.init.arguments;
        if (wrapped?.type === 'Identifier') promisified.push([node.id.name, wrapped.name]);
      },
      CallExpression(node) {
        if (node.callee?.type === 'Identifier') calls.push(node);
      },
      'Program:exit'() {
        for (const name of childProcessBindings) spawners.add(name);
        for (const [name, wrapped] of promisified) {
          if (childProcessBindings.has(wrapped)) spawners.add(name);
        }
        for (const node of calls) {
          if (!spawners.has(node.callee.name)) continue;
          if (setsWindowsHideOtherThanTrue(node)) {
            context.report({ node, message: VALUE_MESSAGE });
            continue;
          }
          const text = source.getText(node);
          if (text.includes('windowsHide:') || text.includes('withHiddenWindowsConsole(')) continue;
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
};
