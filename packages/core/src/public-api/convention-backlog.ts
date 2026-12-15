const PROPERTY_SEGMENT = String.raw`(?:\.[A-Za-z_$][\w$]*|\["(?:[^"\\]|\\.)*"\])`;

export interface BacklogEntry {
  readonly rules: readonly string[];
  readonly reason: string;
}

export type Backlog = Readonly<Record<string, BacklogEntry>>;

export interface BacklogViolation {
  readonly location: string;
  readonly rule: string;
}

export interface BacklogDifferences<Violation extends BacklogViolation> {
  readonly unlisted: readonly Violation[];
  readonly stale: readonly string[];
}

function backlogLocationMatcher(location: string): (candidate: string) => boolean {
  if (!location.includes('[*]')) return (candidate) => candidate === location;
  const pattern = new RegExp(
    `^${location
      .split('[*]')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join(PROPERTY_SEGMENT)}$`,
  );
  return (candidate) => pattern.test(candidate);
}

function occurs(
  violations: readonly BacklogViolation[],
  rule: string,
  matches: (candidate: string) => boolean,
): boolean {
  return violations.some((violation) => violation.rule === rule && matches(violation.location));
}

export function backlogDifferences<Violation extends BacklogViolation>(
  violations: readonly Violation[],
  backlog: Backlog,
): BacklogDifferences<Violation> {
  const entries = Object.entries(backlog).map(([location, { rules }]) => ({
    location,
    rules,
    matches: backlogLocationMatcher(location),
  }));
  const covers = (entry: (typeof entries)[number], violation: Violation) =>
    entry.rules.includes(violation.rule) && entry.matches(violation.location);
  return {
    unlisted: violations.filter((violation) => !entries.some((entry) => covers(entry, violation))),
    stale: entries.flatMap((entry) =>
      entry.rules
        .filter((rule) => !occurs(violations, rule, entry.matches))
        .map((rule) => `${entry.location}: ${rule}`),
    ),
  };
}

export function prunedBacklog(violations: readonly BacklogViolation[], backlog: Backlog): Backlog {
  return Object.fromEntries(
    Object.entries(backlog).flatMap(([location, entry]) => {
      const matches = backlogLocationMatcher(location);
      const rules = entry.rules.filter((rule) => occurs(violations, rule, matches));
      return rules.length === 0 ? [] : [[location, { ...entry, rules }]];
    }),
  );
}
