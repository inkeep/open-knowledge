// FIXTURE — drives `no-raw-time-parse.uncached.test.mjs` via shell-out to oxlint. Not part of
// the main lint: `__fixtures__/` is in `oxlint.config.ts#ignorePatterns`, and
// `__fixtures__/oxlint.fixtures.json` re-enables the rules for the test.
//
// The positives the rule must fire on, each next to a negative it must leave alone.
declare const entry: { modified: string };
declare const thread: { createdAtIso: string; updatedAtIso?: string };
declare const page: { publishedAt: string | null };
declare const row: { sharedAt: string };
declare const at: string;
declare const ms: number;
declare const now: number;
declare const nameA: string;
declare const nameB: string;
declare const dateText: string;
declare const zone: string;
declare const synced: { last_synced_at: string };

// POSITIVE — Date.parse on a time field.
export const p1 = Date.parse(entry.modified);

// POSITIVE — Date.parse of a literal.
export const p2 = Date.parse('2026-12-04T19:00:44Z');

// POSITIVE — new Date of a literal time.
export const p3 = new Date('2026-12-04T19:00:44Z');

// POSITIVE — new Date of a time-named field.
export const p4 = new Date(thread.createdAtIso);

// POSITIVE — new Date of a date-like template.
export const p5 = new Date(`2026-12-04T19:00:44Z`);

// POSITIVE — ordering two time fields with a relational operator.
export const p6 = thread.createdAtIso < (thread.updatedAtIso ?? '');

// POSITIVE — ordering a time field with localeCompare.
export const p7 = row.sharedAt.localeCompare(page.publishedAt ?? '');

// POSITIVE — only the right operand names a time.
export const p8 = nameA < thread.updatedAtIso;

// POSITIVE — only the localeCompare argument names a time.
export const p9 = nameA.localeCompare(row.sharedAt);

// POSITIVE — ordering with > on a time field.
export const p10 = thread.createdAtIso > nameA;

// POSITIVE — ordering with <= on a time field.
export const p11 = nameA <= thread.createdAtIso;

// POSITIVE — ordering with >= on a time field.
export const p12 = thread.createdAtIso >= nameA;

// POSITIVE — an _at-suffixed field.
export const p13 = new Date(synced.last_synced_at);

// POSITIVE — a computed member naming a time field.
export const p14 = new Date(thread['createdAtIso']);

// POSITIVE — an optional-chain member naming a time field.
export const p15 = new Date(thread?.createdAtIso);

// POSITIVE — a date-prefixed template with a substitution.
export const p16 = new Date(`2026-12-04T19:00:44Z${zone}`);

// NEGATIVE — the current instant needs no parse.
export const n1 = new Date();

// NEGATIVE — an epoch number is not text.
export const n2 = new Date(ms);

// NEGATIVE — a clock reading is a number already.
export const n3 = new Date(Date.now());

// NEGATIVE — a value not named as a time is outside the rule's reach.
export const n4 = new Date(at);

// NEGATIVE — equality of two strings is identity, not order.
export const n5 = thread.createdAtIso === thread.updatedAtIso;

// NEGATIVE — localeCompare on names.
export const n6 = nameA.localeCompare(nameB);

// NEGATIVE — arithmetic on clock readings.
export const n7 = now - ms;

// NEGATIVE — ordering two values that are not times.
export const n8 = nameA < nameB;

// NEGATIVE — a template with substitutions that does not begin with a date.
export const n9 = new Date(`${dateText}T00:00:00Z`);
