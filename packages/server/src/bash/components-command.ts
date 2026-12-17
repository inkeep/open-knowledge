import type { Command } from 'just-bash/browser';
import {
  componentList,
  componentReference,
  findComponent,
  type ReferencedComponent,
} from '../component-reference.ts';

const USAGE =
  'components lists the components that a page can use. components <Name> prints the props and an example of one.\n';

export function componentsCommand(components: readonly ReferencedComponent[]): Command {
  return {
    name: 'components',
    async execute(args) {
      if (args.length === 1 && args[0] === '--help') {
        return { stdout: USAGE, stderr: '', exitCode: 0 };
      }
      if (args.length > 1) return { stdout: '', stderr: `components: ${USAGE}`, exitCode: 2 };
      const [name] = args;
      if (name === undefined) return { stdout: componentList(components), stderr: '', exitCode: 0 };
      const component = findComponent(components, name);
      if (component === undefined) {
        return {
          stdout: '',
          stderr: `components: no component is named ${name}. Run components to list them.\n`,
          exitCode: 1,
        };
      }
      return { stdout: componentReference(component), stderr: '', exitCode: 0 };
    },
  };
}
