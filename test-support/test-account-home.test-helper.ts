import type {
  UserInfo,
  UserInfoOptions,
  UserInfoOptionsWithBufferEncoding,
  UserInfoOptionsWithStringEncoding,
} from 'node:os';

const ACCOUNT_HOME = Symbol.for('ok.test.accountHome');

type AccountHomeState = {
  home: string;
  userInfo: typeof import('node:os').userInfo;
};

const os: typeof import('node:os') & { [ACCOUNT_HOME]?: AccountHomeState } =
  process.getBuiltinModule('os');

export function installTestAccountHome(home: string): void {
  const state = os[ACCOUNT_HOME] ?? { home, userInfo: os.userInfo };
  os[ACCOUNT_HOME] = state;
  state.home = home;

  function privateUserInfo(options?: UserInfoOptionsWithStringEncoding): UserInfo<string>;
  function privateUserInfo(
    options: UserInfoOptionsWithBufferEncoding,
  ): UserInfo<Buffer<ArrayBuffer>>;
  function privateUserInfo(options: UserInfoOptions): UserInfo<string | Buffer<ArrayBuffer>>;
  function privateUserInfo(options?: UserInfoOptions): UserInfo<string | Buffer<ArrayBuffer>> {
    const user = options === undefined ? state.userInfo() : state.userInfo(options);
    return {
      ...user,
      homedir: Buffer.isBuffer(user.homedir) ? Buffer.from(state.home) : state.home,
    };
  }

  os.userInfo = privateUserInfo;
  process.getBuiltinModule('module').syncBuiltinESMExports();
}

const home = new URL(import.meta.url).searchParams.get('home');
if (home !== null) installTestAccountHome(home);
