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
