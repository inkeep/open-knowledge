import { type AppState, emptyState, saveAppStateToDir } from '../../../src/main/state-store.ts';

export function seedAppState(userDataDir: string, state: Partial<AppState>): void {
  if (!saveAppStateToDir(userDataDir, { ...emptyState(), ...state })) {
    throw new Error(`The seeded app state could not be written into ${userDataDir}`);
  }
}
