import {
  CLIENT_VERSION_HEADER,
  CONNECTION_TYPE_HEADER,
} from '@inkeep/openknowledge-core/client-version';
import { compareAppVersions } from '@inkeep/openknowledge-core/cloud-constants';
import {
  declaredCloudAppVersion,
  EARLIER_APP_VERSION_FLOOR_HEADER,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  isPublicApiAnswerObject,
  listPublicApiProcedures,
  type PublicApiProcedure,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { isJsonContentType } from '../http/json-media-type.ts';

const LAST_CLOUD_APP_BEFORE_REPLY_CHANGES = '0.90.0-cloud.29240';

const CLOUD_APP_VERSION = /^\d+\.\d+\.\d+-cloud\.\d+(?:\.\d+)?$/;

type FieldEdit = (holder: Record<string, unknown>, key: string) => Record<string, unknown>;
type AnswerEdit = (answer: unknown) => unknown;

function editingAt(value: unknown, segments: readonly string[], edit: FieldEdit): unknown {
  const [segment, ...rest] = segments;
  if (segment === undefined) return value;
  if (segment === '[]') {
    return Array.isArray(value) ? value.map((item) => editingAt(item, rest, edit)) : value;
  }
  if (!isPublicApiAnswerObject(value)) return value;
  if (segment === '*') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, editingAt(entry, rest, edit)]),
    );
  }
  if (rest.length === 0) return edit(value, segment);
  return segment in value ? { ...value, [segment]: editingAt(value[segment], rest, edit) } : value;
}

function atPath(path: string, edit: FieldEdit): AnswerEdit {
  const segments = path.replaceAll('[]', '.[]').split('.');
  return (answer) => editingAt(answer, segments, edit);
}

const omitNull: FieldEdit = (holder, key) =>
  holder[key] === null
    ? Object.fromEntries(Object.entries(holder).filter(([name]) => name !== key))
    : holder;

function nullsOmitted(...paths: readonly string[]): AnswerEdit[] {
  return paths.map((path) => atPath(path, omitNull));
}

function filledIn(path: string, fill: unknown): AnswerEdit {
  return atPath(path, (holder, key) => (key in holder ? holder : { ...holder, [key]: fill }));
}

const WRITE_SUMMARY = nullsOmitted('summary.hint', 'summary.truncatedFrom');
const SETTINGS = nullsOmitted('settings.*.changeBlocked');
const ACCOUNT_SETTINGS = [...SETTINGS, ...nullsOmitted('savedThemesInUse[].scheme.author')];
const COMMENT_THREAD_FIELDS = ['passage.reason', 'target.quote', 'target.prefix', 'target.suffix'];
const COMMENT_THREAD = nullsOmitted(...COMMENT_THREAD_FIELDS);

const { me, brains } = publicApiContract;

const EARLIER_ANSWER_EDITS = new Map<PublicApiProcedure['procedure'], readonly AnswerEdit[]>([
  [me.get, nullsOmitted('deactivatedAt')],
  [me.update, nullsOmitted('deactivatedAt')],
  [me.deletion.reactivate, nullsOmitted('deactivatedAt')],
  [me.settings.get, ACCOUNT_SETTINGS],
  [me.settings.update, ACCOUNT_SETTINGS],
  [me.settings.themes.list, nullsOmitted('items[].scheme.author')],
  [me.settings.themes.get, nullsOmitted('scheme.author')],
  [me.settings.themes.create, nullsOmitted('scheme.author')],
  [me.settings.themes.update, nullsOmitted('scheme.author')],
  [brains.comments.list, nullsOmitted(...COMMENT_THREAD_FIELDS.map((path) => `items[].${path}`))],
  [brains.comments.get, COMMENT_THREAD],
  [brains.comments.create, COMMENT_THREAD],
  [brains.comments.update, COMMENT_THREAD],
  [brains.comments.delete, COMMENT_THREAD],
  [brains.documents.create, WRITE_SUMMARY],
  [brains.documents.content.write, WRITE_SUMMARY],
  [brains.documents.content.findReplace, WRITE_SUMMARY],
  [brains.documents.content.frontmatter.patch, WRITE_SUMMARY],
  [brains.documents.versions.restore, [...WRITE_SUMMARY, ...nullsOmitted('summary')]],
  [brains.search, nullsOmitted('items[].snippet')],
  [
    brains.server.get,
    [
      ...nullsOmitted('uploadLimits', 'trashRetentionDays'),
      filledIn('serves.agentActivity', false),
    ],
  ],
  [brains.settings.get, SETTINGS],
  [brains.settings.update, SETTINGS],
  [brains.space.get, nullsOmitted('resumeBelowBytes')],
]);

let editsByOperation: ReadonlyMap<string, readonly AnswerEdit[]> | undefined;

function earlierAnswerEdits(operationId: string): readonly AnswerEdit[] | undefined {
  editsByOperation ??= new Map(
    listPublicApiProcedures(publicApiContract).flatMap(({ procedure, route }) => {
      const edits = EARLIER_ANSWER_EDITS.get(procedure);
      return edits === undefined ? [] : [[route.operationId, edits] as const];
    }),
  );
  return editsByOperation.get(operationId);
}

function answersEarlierCloudApp(headers: Headers): boolean {
  if (headers.get(CONNECTION_TYPE_HEADER) !== 'desktop') return false;
  const read = (name: string) => headers.get(name);
  const version =
    declaredCloudAppVersion(read) ??
    read(CLIENT_VERSION_HEADER.runtime) ??
    read(EARLIER_APP_VERSION_FLOOR_HEADER.runtime);
  if (version === null || !CLOUD_APP_VERSION.test(version)) return false;
  const order = compareAppVersions(version, LAST_CLOUD_APP_BEFORE_REPLY_CHANGES);
  return order !== null && order <= 0;
}

export async function withEarlierCloudAppAnswer(
  response: Response,
  operationId: string | undefined,
  requestHeaders: Headers,
): Promise<Response> {
  const edits = operationId === undefined ? undefined : earlierAnswerEdits(operationId);
  if (
    edits === undefined ||
    !response.ok ||
    !isJsonContentType(response.headers.get('content-type') ?? undefined) ||
    !answersEarlierCloudApp(requestHeaders)
  )
    return response;
  const answer: unknown = JSON.parse(await response.text());
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return new Response(JSON.stringify(edits.reduce((edited, edit) => edit(edited), answer)), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
