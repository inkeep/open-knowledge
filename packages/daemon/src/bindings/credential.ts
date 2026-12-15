export type CloudCredential =
  | {
      readonly mode: 'session';
      readonly cookieName: string;
      readonly token: string;
      readonly expiresAt: number;
    }
  | { readonly mode: 'bearer'; readonly accessToken: string; readonly expiresAt: number };

export type CloudWindowlessSignIn = 'signed-in' | 'unreachable' | 'refused';
