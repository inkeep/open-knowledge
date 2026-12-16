export const BUILDER_ARCH_NAMES = ['ia32', 'x64', 'armv7l', 'arm64', 'universal'];

export function resolveBuilderArgs(args, host = process) {
  if (args[0] !== '--local') return args;
  const [, flag, ...options] = args;
  const { platform, arch } = host;
  if (flag !== '--win' && flag !== '--linux') {
    throw new Error(`--local needs --win or --linux next. Found ${flag ?? 'no platform flag'}.`);
  }
  if (buildTargetPlatform([flag]) !== platform) {
    throw new Error(`Run the ${flag} installer build on a matching operating system.`);
  }
  if (arch !== 'x64' && arch !== 'arm64') {
    throw new Error(`Local installers require x64 or arm64 Node.js. Found ${arch}.`);
  }
  const extra = options.filter((arg) => arg !== '--' && arg !== `--${arch}`);
  if (extra.some((arg) => BUILDER_ARCH_NAMES.some((name) => arg === `--${name}`))) {
    const remedy =
      platform === 'linux'
        ? 'Build each CPU on a matching Linux host for its native SQLite binding.'
        : 'To package both CPUs, stage both x64 and arm64 native-config binaries in packages/native-config and packages/cli/dist/native before running the builder with --win.';
    throw new Error(
      `This local build targets ${arch} only. Omit the CPU flags or pass --${arch}. ${remedy}`,
    );
  }
  const unsupported = extra.find((arg) => !/^(?:-c|--config)\..+=/.test(arg));
  if (unsupported !== undefined) {
    throw new Error(
      `The local ${flag} build does not accept ${unsupported}. It takes only --${arch} and -c.<key>=<value> or --config.<key>=<value> overrides.`,
    );
  }
  const targets = platform === 'linux' ? [`deb:${arch}`, `rpm:${arch}`] : [`nsis:${arch}`];
  return [flag, ...targets, '--publish', 'never', ...extra];
}

export function buildTargetPlatform(args, host = process) {
  if (args.includes('--win')) return 'win32';
  if (args.includes('--linux')) return 'linux';
  if (args.includes('--mac')) return 'darwin';
  return host.platform;
}

export function sqliteBuildArches(args, host = process) {
  const platform = buildTargetPlatform(args, host);
  if (platform !== host.platform) {
    throw new Error(`Build ${platform} SQLite bindings on a ${platform} host`);
  }
  const requested = args.flatMap((arg) => {
    const match = /^(?:--|(?:deb|rpm|nsis|dmg|zip):)(arm64|x64)$/.exec(arg);
    return match ? [match[1]] : [];
  });
  if (args.includes('--universal')) requested.push('arm64', 'x64');
  if (requested.length > 0) return [...new Set(requested)];
  if (args.includes('--win') || args.includes('--linux')) return ['x64', 'arm64'];
  if (args.includes('--mac')) return ['arm64'];
  return [host.arch];
}
