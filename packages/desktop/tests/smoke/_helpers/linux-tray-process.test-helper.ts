function isTrayArgs(args: readonly string[]): boolean {
  return args.includes('--background') && !args.some((arg) => arg.startsWith('--type='));
}

export function isLinuxTrayProcess(
  executable: string,
  argv: readonly string[],
  expectedExecutable: string,
): boolean {
  if (executable !== expectedExecutable) return false;
  if (argv.length === 1) {
    const [title = ''] = argv;
    const prefix = `${expectedExecutable} `;
    return title.startsWith(prefix) && isTrayArgs(title.slice(prefix.length).split(' '));
  }
  return argv[0] === expectedExecutable && isTrayArgs(argv.slice(1));
}
