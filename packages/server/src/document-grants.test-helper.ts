class EveryDocumentGranted extends Set<string> {
  override has(): boolean {
    return true;
  }
}

export const everyDocumentGranted: ReadonlySet<string> = new EveryDocumentGranted();
