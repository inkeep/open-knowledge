const SYSTEM_RC = 'if ( -r /etc/csh.cshrc ) source /etc/csh.cshrc';
const SYSTEM_LOGIN = 'if ( -r /etc/csh.login ) source /etc/csh.login';
const USER_RC = 'if ( -r "$home/.cshrc" ) source "$home/.cshrc"';
const USER_LOGIN = 'if ( -r "$home/.login" ) source "$home/.login"';
const TCSH_RC = [
  'if ( -r "$home/.tcshrc" ) then',
  'source "$home/.tcshrc"',
  'else',
  USER_RC,
  'endif',
].join('\n');

const LOGIN_STARTUP = [
  'if ( ! $?TERM ) setenv TERM dumb',
  'if ( $?tcsh ) then',
  'set loginsh',
  'if ( "$version," =~ *,lf,* || "$version," =~ *" lf,"* ) then',
  SYSTEM_LOGIN,
  SYSTEM_RC,
  USER_LOGIN,
  TCSH_RC,
  'else',
  SYSTEM_RC,
  SYSTEM_LOGIN,
  TCSH_RC,
  USER_LOGIN,
  'endif',
  'else',
  SYSTEM_RC,
  SYSTEM_LOGIN,
  USER_RC,
  USER_LOGIN,
  'endif',
].join('\n');

export function cshLoginProbeArgs(
  shell: string,
  mode: 'interactive-login' | 'login',
  command: string,
): string[] | undefined {
  const name = shell.slice(shell.lastIndexOf('/') + 1);
  if (name !== 'csh' && name !== 'tcsh') return undefined;
  const script = `${LOGIN_STARTUP}\n${command}`;
  return mode === 'login'
    ? ['-f', '-c', script]
    : ['-f', '-i', '-c', `set prompt = "%# "\n${script}`];
}
