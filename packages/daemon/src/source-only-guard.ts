import type * as Y from 'yjs';

const SOURCE_TEXT_NAME = 'source';

const MUTATING_METHOD_NAMES: ReadonlySet<string> = new Set([
  'insert',
  'insertAfter',
  'delete',
  'push',
  'unshift',
  'set',
  'clear',
  'format',
  'applyDelta',
  'insertEmbed',
  'setAttribute',
  'removeAttribute',
]);

export class SourceOnlyViolationError extends Error {
  readonly typeLabel: string;
  readonly method: string;

  constructor(typeLabel: string, method: string) {
    super(
      `Refused ${method}() on ${typeLabel}: the daemon may mutate only Y.Text('source'). ` +
        `Mutating any other shared type triggers server-side canonicalization.`,
    );
    this.name = 'SourceOnlyViolationError';
    this.typeLabel = typeLabel;
    this.method = method;
  }
}

function blockMutations<T extends object>(type: T, typeLabel: string): T {
  return new Proxy(type, {
    get(target, prop) {
      if (typeof prop === 'string' && MUTATING_METHOD_NAMES.has(prop)) {
        return () => {
          throw new SourceOnlyViolationError(typeLabel, prop);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function guardDocMutations(doc: Y.Doc): Y.Doc {
  return new Proxy(doc, {
    get(target, prop) {
      switch (prop) {
        case 'getText':
          return (name = ''): Y.Text =>
            name === SOURCE_TEXT_NAME
              ? target.getText(name)
              : blockMutations(target.getText(name), `Y.Text('${name}')`);
        case 'getXmlFragment':
          return (name = ''): Y.XmlFragment =>
            blockMutations(target.getXmlFragment(name), `Y.XmlFragment('${name}')`);
        case 'getMap':
          return (name = ''): Y.Map<unknown> =>
            blockMutations(target.getMap(name), `Y.Map('${name}')`);
        case 'getArray':
          return (name = ''): Y.Array<unknown> =>
            blockMutations(target.getArray(name), `Y.Array('${name}')`);
        default: {
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      }
    },
  });
}
