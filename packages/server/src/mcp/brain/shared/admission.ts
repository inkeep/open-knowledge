import { posix } from 'node:path';
import { currentDesktopProduct } from '@inkeep/openknowledge-core/constants/product';
import { type McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { BRAIN_ROOT } from '../../../bash/brain-shell.ts';
import { chosenOpKind } from '../generated/tools/operations.ts';
import { SKILLS_STUDIO_ADVICE } from '../generated/tools/registry.ts';
import { currentMountPath, PREVIOUS_PROJECT_ROOT } from './mount-root.ts';
import { BRAIN_SELECTOR, BRAINS_TOOL } from './previous-names.ts';
import { toolResult } from './tool-result.ts';

const LEGACY_ARGUMENTS_CODE = 'legacy-arguments';

const NOTHING_RAN = 'Nothing ran.';
const BRAIN_HOW_TO = 'Call `brains` for brain names and pass one as `brain`.';
const BRAIN_AND_CWD_HOW_TO =
  'Call `brains` for brain names, pass one as `brain`, and give `cwd` as a folder inside that brain, such as `notes` or `/brain/notes`.';
const SINGLE_BRAIN_HOW_TO =
  'This connection serves one brain: pass it as `brain`, or leave `brain` out.';
const SINGLE_BRAIN_AND_CWD_HOW_TO =
  'This connection serves one brain: pass it as `brain` or leave `brain` out, and give `cwd` as a folder inside that brain, such as `notes` or `/brain/notes`.';

const RETIRED_ARGUMENTS: Readonly<Record<string, ReadonlySet<string>>> = {
  skills: new Set(['query', 'name', 'file', 'scope']),
};

const PREVIOUS_BRAIN_SELECTOR = 'project';

function howTo(declared: ReadonlySet<string>, brainsServed: boolean): string | undefined {
  if (!declared.has(BRAIN_SELECTOR)) return undefined;
  if (!brainsServed) return declared.has('cwd') ? SINGLE_BRAIN_AND_CWD_HOW_TO : SINGLE_BRAIN_HOW_TO;
  return declared.has('cwd') ? BRAIN_AND_CWD_HOW_TO : BRAIN_HOW_TO;
}

function refusal(
  tool: string,
  declared: ReadonlySet<string>,
  reason: string,
  brainsServed: boolean,
): string {
  return [
    `${LEGACY_ARGUMENTS_CODE}: \`${tool}\` ${reason}`,
    howTo(declared, brainsServed),
    NOTHING_RAN,
  ]
    .filter((part) => part !== undefined)
    .join(' ');
}

function quotedNames(names: Iterable<string>): string {
  return [...names].map((name) => `\`${name}\``).join(', ');
}

function unknownArgumentsRefusal(
  tool: string,
  declared: ReadonlySet<string>,
  unknown: readonly string[],
  brainsServed: boolean,
): string {
  const accepted =
    declared.size === 0 ? 'It takes no arguments.' : `It takes ${quotedNames(declared)}.`;
  if (declared.has(BRAIN_SELECTOR) && unknown.includes(PREVIOUS_BRAIN_SELECTOR))
    return refusal(
      tool,
      declared,
      `does not take \`${PREVIOUS_BRAIN_SELECTOR}\`, the earlier name of \`${BRAIN_SELECTOR}\`. ${accepted}`,
      brainsServed,
    );
  const retired = RETIRED_ARGUMENTS[tool];
  if (retired !== undefined && unknown.every((name) => retired.has(name)))
    return refusal(
      tool,
      declared,
      `does not take ${quotedNames(unknown)} anymore. ${accepted}`,
      brainsServed,
    );
  return `\`${tool}\` does not take ${quotedNames(unknown)}. ${accepted} ${NOTHING_RAN}`;
}

function isHostPathLike(value: string): boolean {
  return (
    /^[A-Za-z]:([\\/]|$)/.test(value) ||
    value.startsWith('\\\\') ||
    value.startsWith('//') ||
    /^file:/i.test(value) ||
    value.startsWith('~')
  );
}

function previousRootRefusal(
  tool: string,
  declared: ReadonlySet<string>,
  argument: string,
  path: string,
  current: string,
  brainsServed: boolean,
): string {
  return refusal(
    tool,
    declared,
    `was given ${argument} \`${path}\`, under \`${PREVIOUS_PROJECT_ROOT}\`, the folder earlier releases used for the brain. The brain is at \`${BRAIN_ROOT}\`: use \`${current}\`.`,
    brainsServed,
  );
}

function baseRefusal(
  tool: string,
  declared: ReadonlySet<string>,
  base: unknown,
  brainsServed: boolean,
): string | undefined {
  if (!isArguments(base)) return undefined;
  for (const path of Object.keys(base)) {
    const current = currentMountPath(path);
    if (current !== undefined)
      return previousRootRefusal(tool, declared, 'a read version for', path, current, brainsServed);
  }
  return undefined;
}

function cwdRefusal(
  tool: string,
  declared: ReadonlySet<string>,
  cwd: unknown,
  brainsServed: boolean,
): string | undefined {
  if (cwd === undefined) return undefined;
  if (typeof cwd !== 'string') return undefined;
  if (isHostPathLike(cwd) || cwd.includes('\\'))
    return refusal(
      tool,
      declared,
      `was given \`cwd: ${JSON.stringify(cwd)}\`, a path on this computer. Host folders no longer select a brain or a folder.`,
      brainsServed,
    );
  if (cwd.startsWith('/')) {
    const normalized = posix.normalize(cwd);
    if (normalized === BRAIN_ROOT || normalized.startsWith(`${BRAIN_ROOT}/`)) return undefined;
    const current = currentMountPath(cwd);
    if (current !== undefined)
      return previousRootRefusal(tool, declared, 'the working folder', cwd, current, brainsServed);
    return refusal(
      tool,
      declared,
      `was given \`cwd: ${JSON.stringify(cwd)}\`, an absolute path outside \`${BRAIN_ROOT}\`. Host folders no longer select a brain or a folder.`,
      brainsServed,
    );
  }
  const resolved = posix.resolve(BRAIN_ROOT, cwd);
  if (resolved === BRAIN_ROOT || resolved.startsWith(`${BRAIN_ROOT}/`)) return undefined;
  return refusal(
    tool,
    declared,
    `was given \`cwd: ${JSON.stringify(cwd)}\`, which leaves the brain.`,
    brainsServed,
  );
}

function brainSelectorRefusal(
  tool: string,
  declared: ReadonlySet<string>,
  project: unknown,
  brainsServed: boolean,
): string | undefined {
  if (typeof project !== 'string') return undefined;
  if (project.startsWith('/') || isHostPathLike(project) || project.includes('\\'))
    return refusal(
      tool,
      declared,
      `was given \`brain: ${JSON.stringify(project)}\`, a folder path. \`brain\` takes a brain name.`,
      brainsServed,
    );
  return undefined;
}

function argumentsRefusal(
  tool: string,
  declared: ReadonlySet<string>,
  raw: unknown,
  brainsServed: boolean,
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const args = raw as Record<string, unknown>;
  const unknown = Object.keys(args).filter((key) => !declared.has(key));
  if (unknown.length > 0)
    return unknown.includes('cwd')
      ? refusal(
          tool,
          declared,
          `does not take \`cwd\`; the working folder no longer selects a brain. Unknown: ${quotedNames(unknown)}.`,
          brainsServed,
        )
      : unknownArgumentsRefusal(tool, declared, unknown, brainsServed);
  return (
    brainSelectorRefusal(tool, declared, args[BRAIN_SELECTOR], brainsServed) ??
    cwdRefusal(tool, declared, args.cwd, brainsServed) ??
    baseRefusal(tool, declared, args.base, brainsServed)
  );
}

function declaredKeys(schema: z.ZodObject): Set<string> {
  return new Set(Object.keys(schema.shape));
}

type WithheldOps = Readonly<Record<string, string>>;

function isArguments(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withheldRefusal(withheld: WithheldOps | undefined, value: unknown): string | undefined {
  if (withheld === undefined || !isArguments(value)) return undefined;
  const kind = chosenOpKind(value);
  return typeof kind === 'string' && Object.hasOwn(withheld, kind) ? withheld[kind] : undefined;
}

function admittedInputSchema(
  tool: string,
  schema: z.ZodObject,
  withheld: WithheldOps | undefined,
  brainsServed: boolean,
): { readonly '~standard': z.ZodObject['~standard'] } {
  const inner = schema['~standard'];
  const declared = declaredKeys(schema);
  return {
    '~standard': {
      ...inner,
      validate: (value: unknown) => {
        if (isArguments(value) && withheldRefusal(withheld, value) !== undefined) return { value };
        const message = argumentsRefusal(tool, declared, value, brainsServed);
        return message === undefined ? inner.validate(value) : { issues: [{ message }] };
      },
    },
  };
}

const RENAMED_TOOLS: Readonly<Record<string, string>> = {
  projects: BRAINS_TOOL,
};

const RETIRED_TOOLS: Readonly<Record<string, string>> = {
  file: 'shared_with_me',
  file_access: 'share',
  read_file: 'read_asset',
  read_upload: 'read_asset',
};

const UNAVAILABLE_TOOLS: Readonly<Record<string, string>> = {
  skill_registry: SKILLS_STUDIO_ADVICE,
};

type ToolCallHandler = (request: unknown, context: unknown) => Promise<unknown>;

function unknownTool(
  name: string,
  retired: Readonly<Record<string, string>>,
  brainsServed: boolean,
): ProtocolError {
  const replacedBy = Object.hasOwn(retired, name) ? retired[name] : undefined;
  const data = { code: 'unknown-tool', retryable: false, appliedNothing: true };
  const advice = Object.hasOwn(UNAVAILABLE_TOOLS, name) ? UNAVAILABLE_TOOLS[name] : undefined;
  const renamedTo = Object.hasOwn(RENAMED_TOOLS, name) ? RENAMED_TOOLS[name] : undefined;
  if (renamedTo !== undefined)
    return new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      brainsServed
        ? `\`${name}\` is the earlier name of \`${renamedTo}\`, so nothing ran. Call \`${renamedTo}\`.`
        : `\`${name}\` is the earlier name of \`${renamedTo}\`, so nothing ran. This connection serves one brain: call the tool you need with \`brain\`, or leave \`brain\` out.`,
      brainsServed ? { ...data, replacedBy: renamedTo } : data,
    );
  if (advice !== undefined)
    return new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `\`${name}\` is not available on this connection, so nothing ran. ${advice}`,
      data,
    );
  return replacedBy === undefined
    ? new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool ${name} not found`, data)
    : new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `\`${name}\` was replaced by \`${replacedBy}\`. Update the ${currentDesktopProduct().productName} app to use it.`,
        { ...data, replacedBy },
      );
}

function refuseUnknownTools(
  mcp: McpServer,
  registered: ReadonlySet<string>,
  retired: Readonly<Record<string, string>>,
  brainsServed: boolean,
): void {
  const handlers = Reflect.get(mcp.server, '_requestHandlers') as Map<string, ToolCallHandler>;
  const call = handlers.get('tools/call');
  if (!call) throw new Error('The MCP server has no tools/call handler to admit calls through.');
  handlers.set('tools/call', async (request, context) => {
    const name = (request as { params?: { name?: unknown } }).params?.name;
    if (typeof name === 'string' && !registered.has(name))
      throw unknownTool(name, retired, brainsServed);
    return call(request, context);
  });
}

type RegisterTool = (
  name: string,
  config: { readonly inputSchema?: unknown; readonly withheldOps?: WithheldOps },
  callback: unknown,
) => unknown;

function refusingWithheld(withheld: WithheldOps | undefined, callback: unknown): unknown {
  if (withheld === undefined || typeof callback !== 'function') return callback;
  return (args: unknown, ...rest: unknown[]) => {
    const message = withheldRefusal(withheld, args);
    return message === undefined
      ? callback(args, ...rest)
      : toolResult({ error: { code: 'not-implemented', message, retryable: false } });
  };
}

export function admitRawArguments(
  mcp: McpServer,
  {
    retired = RETIRED_TOOLS,
    brainsServed = true,
  }: {
    readonly retired?: Readonly<Record<string, string>>;
    readonly brainsServed?: boolean;
  } = {},
): McpServer {
  const original = Reflect.get(mcp, 'registerTool') as RegisterTool;
  const registered = new Set<string>();
  refuseUnknownTools(mcp, registered, retired, brainsServed);
  const admitting: RegisterTool = (name, { withheldOps, ...config }, callback) => {
    registered.add(name);
    const input = config.inputSchema;
    const object =
      input && typeof input === 'object'
        ? '~standard' in input
          ? 'shape' in input
            ? (input as z.ZodObject)
            : undefined
          : z.object(input as z.ZodRawShape)
        : undefined;
    const wrapped = object
      ? { ...config, inputSchema: admittedInputSchema(name, object, withheldOps, brainsServed) }
      : config;
    return original.call(mcp, name, wrapped, refusingWithheld(withheldOps, callback));
  };
  Reflect.set(mcp, 'registerTool', admitting);
  return mcp;
}
