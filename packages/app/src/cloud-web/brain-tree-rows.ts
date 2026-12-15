import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import type { ShellBrain } from './shell-lists';

const PATH_SEPARATOR = '/';
const DIVISION_SLASH = '∕';
const FOLDER_SEPARATORS = /[\\/]+/;

function treeRowsByLabel<Row>(
  rows: readonly Row[],
  name: (row: Row) => string,
  distinction: (row: Row) => string,
): ReadonlyMap<string, Row> {
  const nameCounts = new Map<string, number>();
  for (const row of rows) nameCounts.set(name(row), (nameCounts.get(name(row)) ?? 0) + 1);
  const labelled = new Map<string, Row>();
  for (const row of rows) {
    const suffix = ` (${distinction(row)})`.replaceAll(PATH_SEPARATOR, DIVISION_SLASH);
    const nameIsShared = (nameCounts.get(name(row)) ?? 0) > 1;
    let label = `${name(row)}${nameIsShared ? suffix : ''}`.replaceAll(
      PATH_SEPARATOR,
      DIVISION_SLASH,
    );
    while (labelled.has(label)) label += suffix;
    labelled.set(label, row);
  }
  return labelled;
}

export function brainTreeRows(brains: readonly ShellBrain[]): ReadonlyMap<string, ShellBrain> {
  return treeRowsByLabel(
    brains,
    (brain) => brain.name,
    (brain) => brain.alias,
  );
}

export interface ThisComputerTreeRow {
  readonly brain: LocalListedBrain;
  readonly distinction: string;
  readonly title?: string;
}

function enclosingFolderName(folder: string): string | null {
  const parts = folder.split(FOLDER_SEPARATORS).filter((part) => part !== '');
  return parts.length > 1 ? parts[parts.length - 2] : null;
}

function thisComputerTreeRow(
  brain: LocalListedBrain,
  namesakes: readonly LocalListedBrain[],
): ThisComputerTreeRow {
  const parent = brain.folder === null ? null : enclosingFolderName(brain.folder);
  const parentTellsApart =
    parent !== null &&
    namesakes.filter(({ folder }) => folder !== null && enclosingFolderName(folder) === parent)
      .length === 1;
  return {
    brain,
    distinction:
      brain.folder === null
        ? String(namesakes.indexOf(brain) + 1)
        : parentTellsApart
          ? parent
          : brain.folder,
    title:
      namesakes.length > 1 && brain.folder !== null ? `${brain.name} (${brain.folder})` : undefined,
  };
}

export function thisComputerTreeRows(
  brains: readonly LocalListedBrain[],
): ReadonlyMap<string, ThisComputerTreeRow> {
  return treeRowsByLabel(
    brains.map((brain) =>
      thisComputerTreeRow(
        brain,
        brains.filter((other) => other.name === brain.name),
      ),
    ),
    (row) => row.brain.name,
    (row) => row.distinction,
  );
}
