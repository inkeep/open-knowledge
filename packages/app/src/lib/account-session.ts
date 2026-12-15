let accountSession = 0;

export function currentAccountSession(): number {
  return accountSession;
}

export function advanceAccountSession(): void {
  accountSession += 1;
}
