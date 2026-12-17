import type { AgentWriteIntake } from './agent-write-disk.ts';

export const DOCUMENT_IN_CONFLICT_TITLE = "The document's file on disk cannot be taken in.";

export type IntakeRefusalReason = Extract<AgentWriteIntake, { kind: 'refused' }>['reason'];

export class DocumentInConflictError extends Error {
  readonly file: string;
  readonly intakeRefusal: IntakeRefusalReason;
  override readonly name = 'DocumentInConflictError' as const;

  constructor(opts: { file: string; intakeRefusal: IntakeRefusalReason }) {
    super(`The file on disk cannot be taken in: ${opts.file}`);
    this.file = opts.file;
    this.intakeRefusal = opts.intakeRefusal;
  }
}

const INTAKE_REFUSAL_DETAILS: Readonly<Record<IntakeRefusalReason, string>> = {
  'invalid-utf8':
    'The file on disk is not valid UTF-8 text, so OpenKnowledge cannot take it in or write over it. Nothing was written. Tell the user which file it is; a write goes ahead once someone saves the file as text again.',
  'document-identity-changed':
    'The file on disk no longer belongs to the version of this document OpenKnowledge last saved there: the document was removed or moved, or has no saved version to merge the file with. Nothing was written. Tell the user which file it is.',
};

export function documentInConflictDetail(err: DocumentInConflictError): string {
  return INTAKE_REFUSAL_DETAILS[err.intakeRefusal];
}

const loggedRefusals = new WeakSet<DocumentInConflictError>();

export function logDocumentInConflictRefusal(err: DocumentInConflictError, handler: string): void {
  if (loggedRefusals.has(err)) return;
  loggedRefusals.add(err);
  console.warn(
    JSON.stringify({
      event: 'document-in-conflict-write-refused',
      handler,
      'doc.name': err.file,
      intakeRefusal: err.intakeRefusal,
    }),
  );
}
