import * as z from 'zod';

type Def = z.core.$ZodTypeDef;

const CHILD_SLOTS: Readonly<Record<string, readonly string[]>> = {
  optional: ['innerType'],
  nullable: ['innerType'],
  default: ['innerType'],
  prefault: ['innerType'],
  nonoptional: ['innerType'],
  catch: ['innerType'],
  readonly: ['innerType'],
  success: ['innerType'],
  promise: ['innerType'],
  array: ['element'],
  set: ['valueType'],
  record: ['keyType', 'valueType'],
  map: ['keyType', 'valueType'],
  pipe: ['in', 'out'],
  intersection: ['left', 'right'],
  tuple: ['rest'],
  object: ['catchall'],
};

const LIST_SLOTS: Readonly<Record<string, string>> = { union: 'options', tuple: 'items' };

function slot(def: Def, key: string): unknown {
  return Reflect.get(def, key);
}

function shapeOf(def: Def): Readonly<Record<string, unknown>> {
  const shape = slot(def, 'shape');
  return def.type === 'object' && typeof shape === 'object' && shape !== null ? { ...shape } : {};
}

function lazyTarget(def: Def): (() => unknown) | undefined {
  const getter = slot(def, 'getter');
  return def.type === 'lazy' && typeof getter === 'function' ? () => getter() : undefined;
}

function listOf(def: Def): readonly unknown[] {
  const key = LIST_SLOTS[def.type];
  const list = key === undefined ? undefined : slot(def, key);
  return Array.isArray(list) ? list : [];
}

function children(def: Def): unknown[] {
  const target = lazyTarget(def);
  return [
    ...(CHILD_SLOTS[def.type] ?? []).map((key) => slot(def, key)),
    ...listOf(def),
    ...Object.values(shapeOf(def)),
    ...(target === undefined ? [] : [target()]),
  ];
}

export function mapValuesOnRead<Input, Output>(
  source: Readonly<Record<string, Input>>,
  transform: (value: Input) => Output,
): Readonly<Record<string, Output>> {
  const result: Record<string, Output> = {};
  for (const [key, value] of Object.entries(source)) {
    Object.defineProperty(result, key, {
      enumerable: true,
      configurable: true,
      get() {
        const child = transform(value);
        Object.defineProperty(result, key, { value: child, enumerable: true, writable: true });
        return child;
      },
    });
  }
  return result;
}

export interface SchemaRewrite<Selected> {
  readonly select: (schema: z.ZodType) => Selected | undefined;
  readonly replace: (
    schema: z.ZodType,
    selected: Selected,
    withRewrittenChildren: () => z.ZodType,
  ) => z.ZodType;
}

export function schemaRewriter<Selected>({
  select,
  replace,
}: SchemaRewrite<Selected>): (schema: z.ZodType) => z.ZodType {
  const containsCache = new WeakMap<z.ZodType, boolean>();
  const rewrittenCache = new WeakMap<z.ZodType, z.ZodType>();

  function contains(schema: unknown, visiting = new Set<z.ZodType>()): boolean {
    if (!(schema instanceof z.ZodType) || visiting.has(schema)) return false;
    const cached = containsCache.get(schema);
    if (cached !== undefined) return cached;
    const outermost = visiting.size === 0;
    visiting.add(schema);
    const found =
      select(schema) !== undefined ||
      children(schema._zod.def).some((child) => contains(child, visiting));
    visiting.delete(schema);
    if (found || outermost) containsCache.set(schema, found);
    return found;
  }

  function rewrittenChild(schema: unknown): unknown {
    return schema instanceof z.ZodType ? rewritten(schema) : schema;
  }

  function rewrittenDef(def: Def): Def {
    const changes: Record<string, unknown> = {};
    for (const key of CHILD_SLOTS[def.type] ?? []) {
      const child = slot(def, key);
      if (child !== undefined) changes[key] = rewrittenChild(child);
    }
    const listKey = LIST_SLOTS[def.type];
    if (listKey !== undefined) changes[listKey] = listOf(def).map(rewrittenChild);
    if (def.type === 'object') changes.shape = mapValuesOnRead(shapeOf(def), rewrittenChild);
    const target = lazyTarget(def);
    if (target !== undefined) {
      changes.getter = () => rewrittenChild(target());
      changes._cachedInner = undefined;
    }
    return z.core.util.mergeDefs(def, changes);
  }

  function rewritten(schema: z.ZodType): z.ZodType {
    if (!contains(schema)) return schema;
    const cached = rewrittenCache.get(schema);
    if (cached !== undefined) return cached;
    const withRewrittenChildren = () => schema.clone(rewrittenDef(schema._zod.def));
    const selected = select(schema);
    const twin =
      selected === undefined
        ? withRewrittenChildren()
        : replace(schema, selected, withRewrittenChildren);
    rewrittenCache.set(schema, twin);
    return twin;
  }

  return rewritten;
}
