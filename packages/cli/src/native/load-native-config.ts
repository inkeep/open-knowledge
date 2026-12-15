import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const NATIVE_CONFIG_PACKAGE = '@inkeep/openknowledge-native-config';

function isModuleNotFound(err: unknown): boolean {
  const code =
    err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
  return code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND';
}

const MAX_CAUSE_DEPTH = 5;

export function describeValue(value: unknown): string {
  if (!value || typeof value !== 'object') return String(value);
  return `${typeof value} keys=[${Object.keys(value).join(',')}]`;
}

function nativeErrorChain(err: unknown): Error[] {
  const causes: Error[] = [];
  const seen = new WeakSet<object>();
  let current: unknown = err;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    causes.push(current);
    current = current.cause;
  }
  return causes;
}

export function describeNativeFailure(context: string, err: unknown): string {
  const messages = nativeErrorChain(err).map((error) => error.message);
  if (messages.length === 0) return `${context}: ${describeValue(err)}`;
  return `${context}: ${messages.reverse().slice(0, MAX_CAUSE_DEPTH).join(' -> ')}`;
}

export function debugNativeLoadFailure(context: string, err: unknown): void {
  if (!process.env.OK_DEBUG_NATIVE) return;
  process.stderr.write(`[openknowledge] native-config ${describeNativeFailure(context, err)}\n`);
}

const BUNDLED_LOADER_SUBPATH = ['..', 'dist', 'native', 'index.js'];

export class MissingNativeBindingError extends Error {
  constructor(binding: string, bundled: string[], cause: Error) {
    super(
      `Missing ${binding}. Bundled bindings: ${bundled.join(', ') || 'none'}. ` +
        'For a single-target local build, rebuild for this target or install @inkeep/openknowledge from npm with prebuilt bindings. ' +
        'If your npm installation is incomplete, reinstall it.',
      { cause },
    );
  }
}

function classifyLoadFailure(err: unknown, loader: () => string): unknown {
  if (!(err instanceof Error)) return err;
  for (const cause of nativeErrorChain(err)) {
    if (!isModuleNotFound(cause)) continue;
    const binding = /^Cannot find module '\.\/(native-config\.[a-z0-9-]+\.node)'(?:\n|$)/.exec(
      cause.message,
    )?.[1];
    if (!binding || binding === 'native-config.darwin-universal.node') continue;
    let bundled: string[];
    try {
      bundled = readdirSync(dirname(loader()))
        .filter((name) => /^native-config\.[a-z0-9-]+\.node$/.test(name))
        .sort();
    } catch {
      return err;
    }
    return bundled.includes(binding) ? err : new MissingNativeBindingError(binding, bundled, err);
  }
  return err;
}

export interface NativeConfigResolver {
  requireModule: (id: string) => unknown;
  moduleUrl: string;
}

export function requireNativeConfigModule(
  resolver: Partial<NativeConfigResolver> = {},
  onLoadFailure: (context: string, err: unknown) => void = debugNativeLoadFailure,
): unknown | null {
  const moduleUrl = resolver.moduleUrl ?? import.meta.url;
  const requireModule = resolver.requireModule ?? createRequire(moduleUrl);

  const loader = join(dirname(fileURLToPath(moduleUrl)), ...BUNDLED_LOADER_SUBPATH);
  try {
    return requireModule(loader);
  } catch (err) {
    const failure = classifyLoadFailure(err, () => loader);
    if (!isModuleNotFound(failure)) onLoadFailure('bundled loader failed to load', failure);
  }

  try {
    return requireModule(NATIVE_CONFIG_PACKAGE);
  } catch (err) {
    const failure = classifyLoadFailure(err, () =>
      createRequire(moduleUrl).resolve(NATIVE_CONFIG_PACKAGE),
    );
    if (!isModuleNotFound(failure)) onLoadFailure('workspace addon failed to load', failure);
    return null;
  }
}
