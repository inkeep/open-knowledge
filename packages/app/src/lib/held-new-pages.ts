export interface HeldNewPage {
  readonly docName: string;
  readonly holdId: string;
}

export interface HeldNewPages {
  readonly awaiting: readonly HeldNewPage[];
  readonly created: readonly HeldNewPage[];
}
