# Cloud sync failure catalogue

Every place the daemon can fail while keeping a cloud project in a local folder, what the user
sees, and how it recovers. One row per `FailureSite` in
[`src/failure-classes.ts`](src/failure-classes.ts), then one row per doc-level early return that
intentionally emits nothing.

A new failure lands by editing four places: this catalogue, the `FailureSite` union, the
`FAILURE_FIXTURES` map, and the renderer's reason copy. `src/failure-classes.test.ts` fails when a
site or a reason is missing from any of them.

## Classes

| Class | Meaning | Default owner |
| --- | --- | --- |
| T | Temporary outage | System |
| P | Local precondition | User |
| C | Content conflict | User |
| M | Sync metadata divergence | System first |
| B | Internal invariant failure (backstop) | System, then product |
| I | Informational, auto-resolved | Nobody |

`classifyFailure(err, site)` decides the reason; the owner follows `DEFAULT_OWNER` unless the
classification names one, as a refused create does. When the retry budget runs out, the entry
stays system-owned with an `exhausted` recovery lifecycle, or keeps retrying slowly if it is
`unreachable`, as described in [Automatic recovery](#automatic-recovery). Exclusion makes a
retained document incident user-owned with `nextRetryAtMs: null`, keeping its reason, detail,
shape, identity and custody. A failed download of a Cloud page into an ignored path can record
`origin: 'excluded-download'`. Whether it does, who owns the incident and whether it has a
scheduled retry depend on which writer records it, as defined under
[Exclusion and path refusals](#exclusion-and-path-refusals).

## Automatic recovery

Every path that can start work on a failed document,
the watcher, the inventory pass, startup, reconciliation, remote changes, lineage recovery,
publication servicing and the retry timer, draws from one budget per incident. Each start is
recorded in `recovery_operation` and charged to its `recovery_episode` before any effect, so a
crash cannot grant a free start. When a file waiting at the open-document limit is refused there
again, the same transaction that records the refusal deletes the incident's finished starts other
than its first and the one just refused, so while consecutive starts are refused at the limit the
incident keeps two `recovery_operation` rows plus any start whose outcome is unknown. A file
whose starts alternate between the limit and another failure keeps one row per start until two
refusals at the limit follow each other. The budget is six starts including the first failure,
the existing jittered waits of 2, 10, 30, 120 and 300 seconds, no new start more than 15 minutes
after the first, and at most four recovery starts per two-second maintenance tick across all
paths. The due time is stored, so restarts and repeated events never shorten a wait, and a
failure reported by another path while a retry is waiting neither spends an attempt nor moves the
wait, except a failure of another kind on a file waiting at the open-document limit, which starts
its own budget (see below). A retry reruns the document's sync inside its own start, and the
incident clears only when the saved base matches the file on disk. Time spent unreachable,
disk-full or asleep extends the 15-minute window by the same amount, and so does a wait the
Cloud requests with `Retry-After`, which is capped at 15 minutes. Being offline blocks
recovery starts only; an ordinary edit still queues into its open binding until the connection
returns.

An `unreachable` incident, where a request for this page timed out, lost or could not open its
connection or got a 5xx answer, the lookup before creating a new page got a 429 from a gateway
rather than the Cloud API, or live editing was unavailable, while the folder stayed reachable,
never runs out. After its six starts it keeps
retrying the same work after waits of 10, 20 and 40 minutes and then every hour, jittered like the
first five, with no attempt limit and no 15-minute window. Slow retries take at most one start per
two-second maintenance tick per synced folder, after the pages still on their first six starts, and
send nothing while the folder is unreachable. The attempt count and due time are stored with the
episode, so a restart resumes at the same step, and a stored wait longer than the longest the
schedule can produce (72 minutes) is cut back to that at startup. From its sixth failed start on,
each failed start also deletes the incident's finished starts other than its first and that one, as
at the open-document limit. A page waiting for an open document (`resident-limit`) keeps its own
handling, and a Cloud refusal (`cloud-rejected`), including a rate limit or busy answer the Cloud
API itself classifies, or an unclassified failure (`internal`) still stops.

For a scheduled unreachable page, a sign-in refusal on its first metadata request asks for
sign-in and restores the previous attempt count and due time when recovery storage can record
the response. This covers both a resident page and one binding again after restart. The same
transaction closes the rejected receipt. If the write stays blocked through shutdown, the
receipt stays open and the next start of folder sync treats it as cut off.

A start of an `unreachable` incident can be cut off before its result is recorded: the daemon
crashes, is force quit, or is stopped at its shutdown deadline while a request or a write is still
pending. The start stays charged, and the incident stays `unreachable` and waits one full retry
wait, counted from when folder sync starts again, so its automatic retries continue. A page waiting
for an open document (`resident-limit`) is recorded as `internal` instead, with a budget of its own
that can run out.

A new file whose creation was cut off before its Cloud identity could be confirmed is held for
comparison with no retry scheduled, whatever its incident's cause.

When a due resident-page retry discovers that its Cloud page is missing or replaced, the same
attempt goes through authoritative listing reconciliation. An incomplete confirmation leaves
the page scheduled, including when sign-in expires during that confirmation. A Cloud deletion
that loses to a newer local edit settles nothing: the page keeps its recovery incident, also when
a later listing tries the deletion again, so it is not reported synced while its Cloud page is gone.

When the budget runs out, the episode records `exhausted` with the limit that stopped it
(`attempts` or `deadline`) and stays system-owned. The folder badge shows needs-attention, the
row says "Couldn't sync this file", and the row offers Open folder, Copy details and Report
problem. Copy details copies the incident ID, reason, attempts, lifecycle, stop reason, attempt
limit and deadline, never document content. A page on slow retries shows no needs-attention
badge. Its row says "Couldn't sync this file", or "Couldn't sync this deletion" for an unsent
deletion, and that sync keeps trying on its own, with the same three actions, and Copy details
reports no attempt limit and no deadline.

A stopped, user-held or slow-retrying incident reopens in place, with a fresh budget, on
relevant evidence:
the local file's digest differs from the one recorded at its last start, a file refused for size,
encoding, path or permission reads again, the Cloud listing revision differs (including the page
leaving the listing), the bound replica of an incident shows an outside Cloud edit that is neither
the base nor the local text (not for a slow-retrying incident or an `unreachable` incident an
earlier build stopped after six starts: for those a Cloud edit counts once the listing revision
changes), a `permission` row's file and folder pass an access probe (at most once per 30 seconds
per file, four per tick), an ignore file that becomes readable again (this also reopens an
incident that is still waiting, because the outage spent its starts), or the daemon starts as a
different build
(`OK_DESKTOP_VERSION`). An `unreachable` row for a `resident-limit` refusal also reopens, even
while still waiting, when the daemon releases one of its own idle document connections, once
after a restart, in the new daemon process, and for a new round of attempts when its attempts or
deadline are spent and its next retry comes due. The same three reopenings apply to a
`cloud-edit-capacity` row when a local or Cloud change to its file reaches the daemon. A failure of
another kind on a file waiting at the open-document limit starts a budget of its own: six starts
counting that failure, 15 minutes from it, and waits from 2 seconds again. The file stops only if
those starts keep failing that way, because a refusal at the limit in between returns it to
waiting, so a file whose starts alternate between the limit and another failure keeps retrying.
An `unreachable` failure moves to slow retries instead of stopping. An
exhausted incoming move also reopens when the local file is still present, its last attempt failed
because the destination's content could not be read or the destination was gone when the rename
bound it, and Cloud identifies the same page at a different name from that destination. Only those
two failures record the destination, so an attempt that failed any other way, such as a bind that
timed out, and an incident recorded by an earlier build do not reopen this way. Unchanged content,
the daemon's own writes and echoes, timers, opening the window and restarting the same build do not
reopen it, apart from those resident-limit reopenings. Conflict and conflict-marker rows keep their
content choices, and an interrupted creation whose identity is uncertain stays held for comparison.

Before a binding is replaced, the disk file, base, saved replica, live copy and any conflict
sides are written to `recovery_version` as one checkpoint referenced from the episode, with one
logical replacement per episode. If that cannot be saved, the replacement does not run. Binds for
a failing document wait at most five seconds for the Cloud existence check and the handshake, and
one retry pass stops starting new retries after six seconds, so one slow document cannot hold
the shared queue for long. Network work still runs inside the queue; moving it out is follow-up
work.

Every server the daemon syncs with, OpenKnowledge Cloud and the local folder host, owns document
identity. Until `GET /v1/brains/{brainId}/server` answers, sync holds new changes and checks the server again. A background process too old to report automatic recovery shows a restart notice
and keeps Repair this file and Repair cloud sync.

## Exclusion and path refusals

The shared `path-refused` presentation for document rows, asset holds and command failures is:

"Couldn't sync this path. Check that it's included in sync and stays inside the folder."

Rows with this reason offer "Open folder". The copy comes from
`cloudFolderStuckReasonCopy` and `cloudFolderCommandFailureCopy`; it covers both excluded paths
and containment refusals. Saved ignore-file changes apply while folder sync is running. Restarting can rescan the folder,
but does not fix an unsafe path. Exclusion does not remove earlier Cloud uploads or retained local recovery data.

Unreadable or nonregular ignore files suspend affected reads and uploads instead of being skipped, except in the excluded-download retirement case below that still fails the whole pass. Missing ignore files remain ordinary absence. Local recovery data stays retained. After fixing the policy file, affected work resumes through its ordinary retry or scan, and incidents recorded for the files it held reopen with a fresh retry budget. A user-owned incident can still be retried with Retry. If recovery storage fails, an admission-fenced live document remains in memory until its latest replica is saved. Shutdown drains the owned work and attempts recovery even when an earlier cleanup step fails. Failed recovery preserves the connection and folder lock. The folder host retries every 2 seconds; its parent reports a shutdown refusal after the configured deadline (2 seconds by default) instead of killing it. The background host retains its control socket, status and process lock after that refusal. Restore storage access and retry. Once the latest replica is durable, the ordinary forced-shutdown deadline resumes, including when the original caller has already returned. Parent-death monitoring continues during recovery retries; an orphaned folder host preserves the edits until saving succeeds and then exits without waiting for its missing owner. Forcing either process to quit before saving can lose in-memory edits.

A retained excluded document incident keeps its original classification instead of becoming a
`path-refused` row. Startup admission and retry admission suspend its automatic retries and make
its live, persisted and emitted state user-owned with no scheduled retry. Retry, Repair and
Resolve return `path-refused` for an excluded path without replacing the retained incident or
its custody. Re-include the path before using those actions. A status-only
incident with no retained custody can still retire during admission.

Two writers record the durable `excluded-download` origin, and neither records it while a retained
obligation exists. The **admitted** writer handles a download the daemon started as an original
recovery operation; on the Cloud binding that includes every newly appearing ignored page. It
records the origin when the incident's recovery episode is `original`, whether this operation
opened that episode or joined one an earlier original operation opened, and the incident keeps
the owner and schedule of its failure class (recovery SPEC D5, FR-8): a network failure is
system-owned and scheduled, and a permission failure is user-owned with no scheduled retry. When
the episode was opened by an observed failure or a legacy hold, it records no origin and the
incident stays ordinary. The **best-effort** writer handles every other download, such as a mapped
page re-downloaded into its ignored path or a page on a provider without recovery admission. It
leaves an existing ordinary incident unchanged, and a new incident it opens is user-owned with no
scheduled retry; the origin keeps that incident out of automatic recovery.

While the path stays ignored, the due retry, startup admission and Retry each retire a status-only
incident as `local` without downloading anything, as described above. A later failure of the same
admitted download keeps the origin. A passive observation, such as a failed identity read, leaves
an admitted incident, its schedule and its attempts unchanged. A verified Cloud or local change can
still reopen an admitted incident, or one the admitted writer left ordinary, through the ordinary
evidence checks.

A pending download is a listed Cloud page with no local mapping that already holds an
excluded-download incident. A mapped page goes through the reconcile pass's mapped-page step in
every pass that reaches that step, where an ignore policy that cannot be read is an ordinary
failure that removes the origin. When
another synced page leaves the same listing, the pending page keeps its excluded-download origin
and the retirement exits below, unless its Cloud identity matches exactly one synced page that
left, which makes it that page renamed and sends it through the ordinary route. In that listing
an ignore policy that cannot be read for the pending page keeps the incident's origin, and like
any page the pass cannot read it holds the pass's Cloud deletions until a later pass reads it. In
a listing where no synced page leaves, the same unreadable policy is recorded as an ordinary
failure, which removes the origin. A newly appearing ignored page whose identity or content read
fails before its download records the origin only in a listing where no synced page leaves.

A successful download, genuinely occupied destination, complete Cloud listing confirming the source
is gone, or document-not-found read retires only the matching current incident after fresh
exclusion and eligibility checks, whatever its reason or owner. Restored permission, elapsed time
and a failed or partial listing are not evidence for these `server` retirements; the `local`
retirement of a status-only incident during admission needs none. When a complete listing lacks
an admitted download's page but its ignore policy cannot be read, the incident stays with its
origin and the pass applies its other changes. An unreadable policy file also joins the policy recovery described
above and logs `folder.policy-unavailable`; a symlink cycle on the way to it logs
`folder.entry-unavailable`; each is logged at most once a minute per cause. Once the read
succeeds, the next complete listing without the page retires the incident after those checks,
unless admission has already retired a status-only row as `local`. A best-effort row in the same
state still fails the whole pass before the mapped-page step and keeps its origin; once the read
succeeds, the next complete listing without the page retires it after those checks. That is the
only case in which a best-effort row's unreadable policy fails the pass first. Any other pass
that reaches the mapped-page step while the policy is unreadable, one over a partial listing
included, removes a mapped best-effort row's origin there.
An ordinary mark invalidates the origin even if
its classification is unchanged or recovery has stopped. Untagged retained incidents are not
inferred to be downloads; status-only retirement described above still applies.
Source-disappearance retirement requires the requested relative path to remain excluded;
it does not probe the local destination.

[CustodyStore.hasRetainedDocumentArtifacts](src/custody-store.ts) checks mapping, replica, base, pending ordinary
operations, publication, publication absence, conflicts including resolved records, and quarantine
for exclusion admission. [hasExcludedDownloadRetirementObligation](src/custody-store.ts) checks conflicts including
resolved records, quarantine, pending ordinary operations, publication, publication absence and
base-ahead state. Mapping, replica and settled base alone do not block download retirement because
a successful download creates them. Retirement preserves those artifacts.

For a user-owned `internal`, `unreachable` or `cloud-rejected` row reported by a background
process too old to report automatic recovery, the row says "OpenKnowledge couldn't reconnect this file to its cloud copy"
and offers "Repair this file", "Open folder", "Copy details" and "Report problem". A host that
recovers automatically never offers Repair; its stopped rows are described in
[Automatic recovery](#automatic-recovery).
Repair still returns `path-refused` while the path is excluded; re-include it before repairing. Other reasons keep their own presentation.
See the excluded-stuck Cloud-rig suite, `src/excluded-download-origin.test.ts` and
the excluded-download-incidents Cloud-rig suite.

## Emission sites

| Site | Class | Reason or sentinel | Owner | Presentation | Recovery | Fixture |
| --- | --- | --- | --- | --- | --- | --- |
| `batch-op` | B | `internal` | system | Row Retrying, then a stopped row | Per-op isolation and retry with backoff; when the budget runs out, a stopped row | `FAILURE_FIXTURES.internal` at `batch-op` |
| `batch-op` | T | `unreachable` | system | Hidden while Offline | Automatic on the next reachable tick | `FAILURE_FIXTURES.unreachable` |
| `batch-op` | P | `permission` | user | Row with Open folder and Retry | User fixes the permission; the next write or inventory tick clears it. When the refusal came from servicing a publication absence, the absence is serviced again by Retry, the next save of the file, an inventory tick that finds the file's content changed, or the next start, so a fixed permission on an unchanged file waits for Retry | `FAILURE_FIXTURES.permission` |
| `batch-op` | P | `path-refused` | user | [Shared refusal copy](#exclusion-and-path-refusals), with "Open folder" | Restore a safe path inside the folder, or re-include an excluded collision target so subsequent sync work can proceed | `FAILURE_FIXTURES['path-refused']` |
| `recover-bind` | P | `path-refused` | user | [Shared refusal copy](#exclusion-and-path-refusals), with "Open folder"; the row's stored detail names the refusal: `path-traversal`, `symlink-escape`, `symlink-alias`, `not-a-file` or `symlink-cycle`, or "Publication target is not a regular file" | Startup recovery reads each mapped document it re-binds (one with an unconfirmed push, an open row, or a file whose size, time or identity changed since it last synced) through `resolveDocTarget`, which checks the real path against the bound folder when it reads. A refused document is not bound, so nothing reaches it from the cloud. An interrupted publication whose target became a directory or another non-regular file is refused the same way. Make the path a regular file inside the folder again (move the file back, remove the link, or rename the folder or loop); the next pass that reads it ends the row | the symlink-containment Cloud-rig suite: a file or directory replaced by a link while stopped, a loop, and a link swapped in during the bind |
| `server-change` | P | `path-refused` | user | [Shared refusal copy](#exclusion-and-path-refusals), with "Open folder"; the row's stored detail names the refusal: `path-traversal`, `symlink-escape`, `symlink-alias`, `not-a-file` or `symlink-cycle` | A cloud change to a bound document whose file became a link, a folder or a loop is neither merged nor written. Make the path a regular file inside the folder again (move the file back, remove the link, or rename the folder or loop); the next pass that reads it ends the row | the symlink-containment Cloud-rig suite: a bound file swapped for a link, then a cloud edit |
| `reconcile-doc` | P | `path-refused` | user | [Shared refusal copy](#exclusion-and-path-refusals), with "Open folder"; the row's stored detail names the refusal: `path-traversal`, `symlink-escape`, `symlink-alias`, `not-a-file` or `symlink-cycle` | The stranded-document pass and the first bind of a cloud document refuse the path instead of reading or writing it. An unchanged refusal is logged and persisted once. Make the path a regular file inside the folder again (move the file back, remove the link, or rename the folder or loop); the next pass that reads it ends the row | the symlink-containment Cloud-rig suite: the heal cases, including a directory above the document replaced by a loop, and the cloud doc landing on a link, an alias, a directory or a loop |
| `retry` | P | `path-refused` | user | [Shared refusal copy](#exclusion-and-path-refusals), with "Open folder"; the row's stored detail names the refusal: `path-traversal`, `symlink-escape`, `symlink-alias`, `not-a-file` or `symlink-cycle` | The row is user-owned, so the auto-retry pass never picks it up. Make the path a regular file inside the folder again (move the file back, remove the link, or rename the folder or loop); the next pass that reads it ends the row | `ReadEscapeError` classification in `src/failure-classes.test.ts`; no harness drives the auto-retry pass |
| `command` | P | `path-refused` | user | [Shared refusal copy](#exclusion-and-path-refusals), with "Open folder"; the row's stored detail names the refusal: `path-traversal`, `symlink-escape`, `symlink-alias`, `not-a-file` or `symlink-cycle` | For exclusion, Retry and Resolve return `path-refused` while preserving the original retained incident and custody; re-include the path before trying the action again. For containment, the command marks `path-refused`, replacing a conflict classification; once that row ends, the next admitted pass merges again and can raise a new conflict if both sides still differ. Restore a regular file at a safe path inside the folder before retrying | the symlink-containment Cloud-rig suite: Retry on a link, on a loop and on a link whose target is gone, and each resolution strategy |
| `repair` | P | `path-refused` | user | [Shared refusal copy](#exclusion-and-path-refusals), with "Open folder"; the row's stored detail names the refusal: `path-traversal`, `symlink-escape`, `symlink-alias`, `not-a-file` or `symlink-cycle` | For exclusion, Repair returns `path-refused` and preserves the original retained incident and custody; re-include the path before trying Repair again. For containment, Repair marks the incident `path-refused`. Neither refusal trashes or re-creates the file. Restore a regular file at a safe path inside the folder before retrying | the symlink-containment Cloud-rig suite: Repair on a file that became a link |
| `inventory` | P | `path-refused` | user | [Shared refusal copy](#exclusion-and-path-refusals), with "Open folder"; the row's stored detail names the refusal: `path-traversal`, `symlink-escape`, `symlink-alias`, `not-a-file` or `symlink-cycle` | A file swapped for a link between the walk and the read is refused at the read. Make the path a regular file inside the folder again (move the file back, remove the link, or rename the folder or loop); the next pass that reads it ends the row | the symlink-containment Cloud-rig suite: a swap between the inventory walk and its read, and a bound document whose row ends once the same file is back |
| `initial-scan` | P | `path-refused` | user | [Shared refusal copy](#exclusion-and-path-refusals), with "Open folder"; the row's stored detail names the refusal: `path-traversal`, `symlink-escape`, `symlink-alias`, `not-a-file` or `symlink-cycle` | A file swapped for a link after the first walk is refused when the scan reads it. Make the path a regular file inside the folder again (move the file back, remove the link, or rename the folder or loop); the next pass that reads it ends the row | the symlink-containment Cloud-rig suite: a swap after the initial walk |
| `batch-op` | P | `too-large` | user | Row explaining that the file is too large to upload, with Retry, Show in folder and Dismiss | The local file stays unchanged; reduce or split it before retrying. For a file never created in the cloud, the inventory pass clears the row once the file is gone from the folder | `FAILURE_FIXTURES['too-large']`; the sync-create Cloud-rig suite |
| `batch-op` | P | `page-too-large` | user | Row naming the 512 KiB page limit, saying the change was not uploaded, with Keep as read-only file, Show in folder and Dismiss; the tray lists it with the same limit | The cloud page keeps its last synced text. A page edit is not uploaded when it would leave the page over the limit without shrinking it, and a new page over the limit is not created. A folder sync page create the cloud refuses with `document_too_large` lands on the same row. Shrinking the file at or below the limit uploads it and clears the row. Keep as read-only file deletes the cloud page to the trash and uploads the folder file as a stored file under the same name; the stored file records the page it replaced, and trash expiry keeps that page while the file exists. It is decided from the size on disk without reading the file, and is refused while the file fits the limit again, while it is over the upload limit (the refusal names that limit and the page and row stay), inside a skill folder, or when the cloud page changed after the refusal | `FAILURE_FIXTURES['page-too-large']`; `src/failure-classes.test.ts` |
| `batch-op` | P | `page-not-utf8` | user | Row saying the page's file is not saved as UTF-8 text and the change was not uploaded, with Keep as read-only file, Show in folder and Dismiss; the tray lists it as not saved as UTF-8 text | The cloud page keeps its last synced text and the bytes are never decoded into it. Saving the file again as UTF-8 uploads it with one push and clears the row. Keep as read-only file deletes the cloud page to the trash and uploads the folder file's exact bytes as a stored file under the same name, recording the page it replaced. It is refused once the file fits the page limit and reads as UTF-8 again, inside a skill folder, or when the cloud page changed after the refusal. A conflict cannot keep a non-UTF-8 local side as the page; Keep both stores its exact bytes as a separate file | `FAILURE_FIXTURES['page-not-utf8']`; `src/failure-classes.test.ts`; the folder-sync rig's "a bound page whose file on disk stops being UTF-8" |
| `batch-op` | P | `cloud-open-too-large` | user | Row explaining that the cloud page is too large to sync, with Open folder; ask an agent to split it into linked pages without losing content, or preserve the current content before restoring a smaller version | The cloud page must be at or below the 512 KiB open limit before retrying the bind. A connected agent can read it in bounded chunks through `exec`, split it into linked pages, or restore a smaller earlier version through `versions`. Waiting for capacity or closing other pages does not change its size; user-owned entries do not retry automatically | `FAILURE_FIXTURES['cloud-open-too-large']`; `src/doc-connection.test.ts` |
| `batch-op` | P | `cloud-open-failed` | user | Row saying the server couldn't open the page, so it wasn't synced, with Retry and Open folder | The server answered the bind with its page-open failure. The folder's other files keep syncing, and the folder is not paused for sign-in. User-owned entries do not retry automatically; Retry tries the page again | `FAILURE_FIXTURES['cloud-open-failed']`; the sync-recovery Cloud-rig suite |
| `recover-bind` | P | `cloud-open-failed` | user | The same row as the `batch-op` entry above, raised when startup recovery binds a page the server cannot open | User-owned entries do not retry automatically; Retry tries the page again | the sync-recovery Cloud-rig suite |
| `reconcile-doc` | P | `cloud-open-failed` | user | The same row as the `batch-op` entry above, raised when a Cloud rename binds its destination page and the server cannot open it | User-owned entries do not retry automatically; Retry tries the page again | `FAILURE_FIXTURES['cloud-open-failed']` |
| `batch-op` | B | `cloud-rejected` | system | Row Retrying, then a stopped row | Automatic retries, then a stopped row | `FAILURE_FIXTURES['cloud-rejected']` |
| `batch-op` | B | `cloud-rejected` for a folder sync page create the cloud refuses with `batch_sealed`, when a seal reply confirming that batch arrives during the same create attempt | system | Row Retrying, then a stopped row | Automatic retries on the budget, then a stopped row; the stored detail names `batch_sealed`. If every seal reply is lost, the create gets the `internal` row instead, with uncertain identity and no scheduled retry, held for comparison under [Automatic recovery](#automatic-recovery) | `FolderSyncCreateRefusedError` in `src/failure-classes.test.ts` |
| `batch-op` | B | `internal` for a folder sync page create the cloud refuses for any reason other than `batch_sealed`, `permission_changed`, `storage_full`, `storage_limit_reached` or `document_too_large` | system | Row Retrying, then a stopped row | Automatic retries on the budget; the stored detail names the refusal reason | `FolderSyncCreateRefusedError` in `src/failure-classes.test.ts` |
| `batch-op` | B | `internal` for a local page delete the cloud refuses as `stale_version` on its second send in one attempt while the page's text is still its last synced text | system | Row Retrying, then a stopped row | One attempt sends the delete at most twice, the second after a fresh read of the page, so a stop never waits on a delete the cloud keeps refusing. Later attempts follow the retry budget. The file stays deleted on disk and the cloud page stays until a delete applies | the delete-sync unit tests; the folder-sync Cloud-rig suite's delete refused as stale on every send |
| `batch-op` | P | `reserved-path` for a page create whose cloud name the cloud reserves for the app, such as a page in `__file__/` | user | Row naming the root folder the app reserves and saying to move the file out of it or rename that folder, with Open folder | Nothing is sent and no batch carries the create, so the rest of the folder keeps syncing. A change to the file refuses it again on this computer. The inventory pass clears the row once the file is gone from the folder | the sync-create Cloud-rig suite |
| `batch-op` | P | `lost-access` for a folder sync page create the cloud refuses with `permission_changed` | user | Row saying this account cannot add files to the project, with Retry and Open folder | Held for a person instead of spending the retry budget. Retry gives the page one admitted start, and a change to the file reopens it. The inventory pass clears the row once the file is gone from the folder | `FolderSyncCreateRefusedError` in `src/failure-classes.test.ts` |
| `batch-op` | P | `name-refused` for a page create whose path the folder sync page path schema refuses: a name holding a backslash, as a Mac allows, or a path longer than 4096 characters, as Windows can hold | user | Row saying "The cloud won't accept this file's name. Rename it to sync it", with Open folder and Copy details, whose detail names both limits | Nothing about the page is sent, not even the existence check. Renaming it, or a folder it is in, reopens the page, and it syncs on its own. The inventory pass clears the row once the file is gone from the folder | `PagePathRefusedError`; the session unit tests' over-long page path; the create-lane Cloud-rig suite's backslash page |
| `batch-op` | P | `name-refused` for a page create whose file name, or a folder the cloud does not have yet, is not in composed Unicode (NFC) | user | Row saying "The cloud won't accept this file's name. Rename it to sync it", or, when a folder in its path is the decomposed part, "The cloud won't accept the name of this file or of a folder it's in. Rename the file or folder to sync it", with Open folder and Copy details, whose detail names the decomposed part | Nothing is sent. Renaming that part in composed form reopens the page, and it syncs on its own. The inventory pass clears the row once the file is gone from the folder | `PageNameNotComposedError` in `src/failure-classes.test.ts` |
| `batch-op` | P | `name-refused` for a synced page renamed on disk to a name the cloud refuses with `invalid_name`, such as `What's next?.md` | user | Row saying "The cloud won't accept this file's name. Rename it to sync it", with Open folder and Copy details, whose detail names the path the cloud keeps | The cloud page keeps its old name and text, and edits wait in the file. Correcting the refused file or folder name, or going back to the old one, syncs the rename and every edit made in between to the same page, with no Retry. A file both replaced and renamed again while sync is stopped can't be matched to its page, so its text syncs as a new page and the old one is deleted | `PageRenameNameRefusedError`; the refused-rename Cloud-rig suite |
| `batch-op` | P | `project-storage-full` for a folder sync page create the cloud refuses with `storage_full`, whether it refuses the create itself or the batch registration before it, while a delete or rename whose registration it refuses keeps the general refusal path | user | Row saying the brain is full so the change wasn't synced, telling the person to delete pages in the app and empty the trash there to free space, then choose Retry, with Retry and Open folder | Held for a person instead of spending the retry budget, since the project cannot take the page until capacity is restored. Once it is, Retry gives the page one admitted start; a change to the file also reopens it. The inventory pass clears the row once the file is gone from the folder | `FAILURE_FIXTURES['project-storage-full']`; the refused batch registration in `src/failure-classes.test.ts`; the sync-create Cloud-rig suite |
| `batch-op` | P | `page-storage-limit` for a folder sync page create the cloud refuses with `storage_limit_reached` because the workspace is over its document storage limit | user | Row saying the workspace is over its document storage limit and the local file is kept, asking to delete documents or upgrade the workspace plan, with Retry and Open folder | Held for a person instead of spending the retry budget, since the brain takes no new page until the workspace is back within its limit. Once it is, Retry gives the page one admitted start; a change to the file also reopens it. The inventory pass clears the row once the file is gone from the folder | `FAILURE_FIXTURES['page-storage-limit']` |
| `batch-op` | P | `disk-full`, folder-wide error with no document | user | Badge Paused, free up disk space | Write paths pause. An inventory tick resumes them once each volume a failed write targets has room for it and its free space can be read: the size of every held download, and one free block on the folder's and the state dir's volumes. While paused, the daemon logs `disk-full.kept` at the start of each pause and again whenever the reason changes, an errno change included: `room-short` with each short volume's needed and available bytes, or `unmeasurable` with the errno of the volume it could not read, `unknown` when the failure carries none | `FOLDER_WIDE_FIXTURES['disk-full']` |
| `batch-op` | P | `cloud-edit-too-large` | user | Row explaining that the local change would exceed the Cloud editing limit; the local file is kept, with Open folder | Split or reduce the local text before syncing it again. Keep the last confirmed merge base across reconnect and restart so later Cloud changes are merged or reported as a conflict | `FAILURE_FIXTURES['cloud-edit-too-large']`; the sync-repair Cloud-rig suite live refusal and restart cases |
| `batch-op` | T | `cloud-edit-capacity` | system | Row explaining that shared editing capacity is full; the local file is kept, with Retry | Wait for resident capacity to recover, then Retry. Backoff remains temporary rather than escalating to a permanent user failure; unchanged refused content is not acknowledged as saved | `FAILURE_FIXTURES['cloud-edit-capacity']`; the sync-repair Cloud-rig suite capacity refusal and retry cases |
| `batch-op` | T | `unreachable` for a `resident-limit` refusal | system | Row Retrying, never escalated while the project stays full | When a refused document has no stuck row yet, the daemon releases its least-recently-used idle binding if one exists; later refusals while the row stands release nothing. Retries back off and the next one that finds a free slot binds. When the daemon releases one of its own idle document connections, a waiting row reopens on its next pass without Retry, whether or not its file or Cloud revision changed since. A row recorded before a restart reopens once on its first pass in the new process, whether or not anything was released. Once a round's attempts or deadline are spent, the row starts a new round when its next retry comes due, so it keeps retrying on the usual waits until a slot frees, whichever client frees it | `ResidentLimitError` in `src/failure-classes.test.ts` and `src/stuck-registry.test.ts`; `src/doc-connection.test.ts` maps a real-server `resident-limit` refusal; the sync-recovery Cloud-rig suite injects the error at `batch-op`; the idle-bindings Cloud-rig suite covers the release |
| `reconcile-doc` | P | `cloud-edit-too-large` | user | Row explaining that this local change would exceed the Cloud editing limit; the local file is kept, with Open folder and Retry | Reduce or split the local text, then Retry. The local file remains unchanged and custody retains the refused replica when possible. If retention fails, keep the initial refusal row and its attempt count, log the failing step, and surface disk-full causes as a folder-wide pause | the sync-repair Cloud-rig suite |
| `reconcile-doc` | T | `cloud-edit-capacity` | system | Row explaining that project editing capacity is full; the local file is kept. Wait for capacity, then choose Retry | Capacity retries remain temporary past both escalation budgets. The local file stays unchanged and custody retains the refused replica when possible. If retention fails, keep the initial refusal row and its attempt count, log the failing step, and surface disk-full causes as a folder-wide pause | `src/stuck-registry.test.ts`; the sync-repair Cloud-rig suite |
| `server-change` | B | `internal` | system | Row Retrying | Retry re-derives the document from disk and cloud | `FAILURE_FIXTURES.internal` at `server-change` |
| `recover-bind` | M | `internal` or `unreachable` | system | Row Retrying | Automatic retries and the inventory tick, then a stopped row for `internal` and slow retries for `unreachable` | `FAILURE_FIXTURES.internal` at `recover-bind` |
| `recover-bind` | P | `permission` | user | Row asking the user to check permissions, with Open folder and Retry | Startup recovery refuses to bind a document whose on-disk spelling it cannot resolve, because the directory holding it refuses the read, so nothing is written at the recorded path. The user fixes the permission and Retry re-reads the folder, otherwise the next start recovers the document | `FAILURE_FIXTURES.permission` at `recover-bind`; the sync-recovery Cloud-rig suite drives a live `chmod` through startup recovery |
| `recover-missing-doc` | C | `conflict` with shape `modify-delete` | user | Row saying the cloud copy was deleted | Resolve: Keep my version recreates it, Use the cloud version trashes the local copy | `DocNotFoundError` injected at `recover-bind` while the file is on disk |
| `ensure-binding-missing-doc` | C | `conflict` with shape `modify-delete` | user | Row saying the cloud copy was deleted | Resolve: Keep my version recreates it, Use the cloud version trashes the local copy | `DocNotFoundError` injected at `ensure-binding-missing-doc` while the file is on disk |
| `initial-scan` | B | folder-wide error | system | Badge error text | The next reconcile tick and the inventory pass re-enumerate the folder | `FAILURE_FIXTURES.internal` at `initial-scan` |
| `watcher` | B | folder-wide error | system | Badge error text | The local inventory pass is the backstop for missed watcher events | chokidar error such as EMFILE; no injector seam |
| `reconcile-list` | T | reachability turns false after two failures | system | Badge Offline, no rows | The first successful list flips back to reachable | `FAILURE_FIXTURES.unreachable` at `reconcile-list` |
| `reconcile-doc` | B | `internal` | system; new best-effort excluded-download incident: user | Ordinary row: "Retrying". Excluded-download: [reason copy and actions](#exclusion-and-path-refusals) | Per-document isolation, then retry for ordinary incidents. New best-effort excluded-download incidents have no scheduled retry; an admitted one keeps its failure class's schedule, and while its path stays ignored the due retry, startup admission and Retry retire a status-only one as `local` without downloading ([Exclusion and path refusals](#exclusion-and-path-refusals)). Guarded retirement, or re-inclusion followed by Retry, applies to both | `FAILURE_FIXTURES.internal` at `reconcile-doc`; the excluded-download-incidents Cloud-rig suite |
| `reconcile-doc` | P | `permission` | user | Row asking the user to check permissions, with Open folder and Retry. The stranded-document pass opens it when a directory it must list to resolve a document's on-disk spelling refuses the read, which no retry clears. An admitted ignored-page download whose write the folder refuses also opens it | Retry once the permissions allow the read; the stranded pass skips the refused document, so the other documents it covers still heal on later ticks. For an admitted ignored-page download, Retry and startup admission retire a status-only row as `local` without downloading while the path stays ignored; otherwise the retirement exits under [Exclusion and path refusals](#exclusion-and-path-refusals) apply | `FAILURE_FIXTURES.permission` at `reconcile-doc`; the sync-recovery Cloud-rig suite drives a live `chmod` through the heal |
| `materialize` | P | `permission` or `path-refused` | user | Row with the specific fix. A symlink loop at the write target, or a publication target that is not a regular file, is `path-refused`, not `internal` | User acts; the next server change or inventory tick clears it. A first download whose write fails keeps its binding, so the next reconcile writes the file | `FAILURE_FIXTURES.permission` at `materialize`; the symlink-containment Cloud-rig suite: a first bind whose write the folder refuses |
| `merge` | C | `conflict` | user | Row saying both sides changed the file | Resolve in the side-by-side view | `FAILURE_FIXTURES.conflict` at `merge` |
| `merge` | C | `cloud-conflict-markers` | user | Row saying the cloud copy has conflict markers | Self-clears when the cloud text no longer has markers | `FAILURE_FIXTURES['cloud-conflict-markers']` |
| `repair` | B | `internal` | system | Repair returns an error and the row stays | Repair is idempotent; run it again or wait for the retry budget | `FAILURE_FIXTURES.internal` at `repair` |
| `repair` | C | `conflict` with shape `both-modified` | user | Row saying both sides changed the file | Resolve in the side-by-side view; the preserved bytes stay under `trash/repair/` | Diverged local and cloud copies at `repair` |
| `repair` | C | `cloud-conflict-markers` | user | Row saying the cloud copy has conflict markers | The cloud text is never written to disk; self-clears when the markers are gone | `FAILURE_FIXTURES['cloud-conflict-markers']` at `materialize` |
| `command` | B | `internal` | system | The command result carries the message | The command is re-runnable | `FAILURE_FIXTURES.internal` at `command` |
| `command` | P | `permission` | user | Row asking the user to check permissions, with Open folder and Retry, and the command result carries the message | Retry landed while the file or the directory holding it still refuses the read, so nothing was sent. The user fixes the permission and runs Retry again | `FAILURE_FIXTURES.permission` at `command`; the sync-recovery Cloud-rig suite drives a live `chmod` through `retryDoc` |
| `retry` | B | `internal` | system | Row Retrying, then a stopped row | The auto-retry pass isolates each due document, so one throwing entry leaves the rest of the tick and its inventory pass intact. Automatic retries, then a stopped row | `FAILURE_FIXTURES.internal` at `retry`; no injector seam, the pass re-derives the operation from disk and cloud |
| `retry` | P | `permission` | user | Row asking the user to check permissions, with Open folder and Retry | The auto-retry pass refuses a document whose on-disk spelling it cannot resolve, because the file or the directory holding it refuses the read. The row turns user-owned, which takes the document out of the auto-retry set until the user acts | No injector seam at `retry`; the sync-recovery Cloud-rig suite drives a live `chmod` through the auto-retry pass |
| `inventory` | B | folder-wide error | system | Badge error text | The next tick re-runs the pass | `FAILURE_FIXTURES.internal` at `inventory` (folder scope: no document in the context) |
| `inventory` | P | `permission` | user | Row with Open folder and Retry | One unreadable file is isolated; the rest of the pass continues and the next tick clears it | `FAILURE_FIXTURES.permission` at `inventory` (document scope: the context names the path). The same site with a path, injected after the per-document checks, is the birth-time write listed under [Intentionally silent](#intentionally-silent) |

## Asset holds

The asset lane keeps a durable hold on a file it will not sync until the user acts, keyed on
what the refusal is a function of (the bytes, the stat fingerprint, the name, the cloud record, or
the stored-spelling check). Each hold projects to a user-owned stuck row whose subject is `asset:`
plus the path, and the row clears itself once the hold is gone. `AssetHoldError` carries the reason
when a hold travels through `classifyFailure`.

Before the daemon admits an asset path it checks the spelling the filesystem stored for it. When
that check fails, the path is not treated as ignored: its asset work waits and the check is retried
on the backoff ladder. A refused permission opens a `permission` hold, and a symlink loop or a name
too long for the filesystem opens a `path-refused` hold, each with a `spelling` fingerprint. EBUSY
and ETXTBSY climb the whole retry ladder first and only then open a `permission` hold, as the
asset lane's other lock refusals do. Any other failure of the check opens no hold, and the file's
upload status shows Retrying. A hold the check opened clears itself once the check succeeds or the
path is ignored.

| Reason | Class | Owner | Presentation | Recovery | Fixture |
| --- | --- | --- | --- | --- | --- |
| `too-large` | P | user | Row naming the upload limit the cloud last advertised, with Retry, Show in folder and Dismiss; the tray lists it with the same limit (the reason the document lane's oversize refusal also uses, whose row has no limit) | The hold clears when the file changes size or leaves the folder, or when the cloud raises its advertised size cap enough to fit the file. The cap is the one the cloud last advertised, or 100 MiB when it advertises none or the daemon has not read one yet. A failed read of the cloud's limits leaves the cap unchanged | `AssetHoldError('too-large')` in `src/failure-classes.test.ts`; `FAILURE_FIXTURES['too-large']` is the document-lane error |
| `empty-file` | P | user | Row saying the file was emptied, so the cloud keeps its earlier copy, with Open folder. It opens only when a synced file that had bytes is emptied. The daemon never reads or uploads the empty file, so the cloud copy is not replaced. A new empty file, or a re-save of a synced empty file, uploads with no hold | The hold clears when the file changes size or leaves the folder | `FAILURE_FIXTURES['empty-file']` |
| `local-copy-damaged` | P | user | Row saying the copy on this device is damaged so it wasn't uploaded, with Open folder. It opens when the file still has the size, modification time and inode recorded for its upload but its bytes no longer hash to the recorded digest, checked before the create and again before each part. No create or part is sent for it, and an upload already created is ended | The hold clears when the file changes or leaves the folder | `FAILURE_FIXTURES['local-copy-damaged']` |
| `unsupported-file` | P | user | Row saying the cloud can't store this kind of file, with Open folder. The cloud stores every kind, so only an upload the cloud refuses for its kind lands here | The hold clears when the bytes change or the file leaves the folder | `FAILURE_FIXTURES['unsupported-file']` |
| `name-refused` | P | user | Row saying the cloud won't accept the name, with Retry, Remove, Show in folder and Dismiss while the file's upload status is held for this reason, and with Open folder otherwise. A new file whose name breaks the file naming rules, such as `CON.png` or a name holding a backslash, opens it before any batch or upload; a name the cloud refuses when the publication runs opens it too | The hold clears when the user renames the file | `FAILURE_FIXTURES['name-refused']`; the folder sync attachment unit tests' unportable names; the verbatim-names and upload-now Cloud-rig suites |
| `cloud-rejected` | P | user | Row saying "Couldn't sync this file". For a new file whose folder sync snapshot the cloud rejects without naming its path, the next line says "Automatic retries stopped. Your file is kept. Edit it to try again, or report the problem.", with Retry, Remove, Show in folder, Report problem and Dismiss, and the detail says "Cloud rejected this attachment. Edit the file to try again or report the problem." For a rejected change to a synced file the row has no next line and offers Repair this file (unless recovery is automatic), Open folder, Copy details and Report problem, the file's own status says it couldn't sync, and the detail says "Cloud rejected changes to this attachment. Report the problem; sync resumes when the cloud copy changes." Other files in the same snapshot keep syncing | A new file's hold clears when its bytes change, it leaves its path, or on Retry. A synced file's hold clears when its cloud contents or name change, when its cloud record is deleted (the edited file then uploads as a new record), when the file is back to its synced copy, or when Reject changes in a review drops the edit. While it stands a local delete is not sent and an edited file moved elsewhere uploads as a new record; an unchanged copy under another name, or a name that differs only in letter case, still renames the record. Try again sends the change once more, which deletes the cloud copy when its file is gone, and holds it again if the cloud rejects it again. A rename the cloud rejects without an issue naming the new path is held at the new name, keeps the cloud copy under the old one, sends neither the rename nor an edit, and clears when the file is seen under another name, when it is back at its old one with the inode it synced with or with no file left at the new name, when the record changes, or on Try again. A local delete at the new name is not sent. A file edited under the new name uploads as a new record, unless the name differs only in letter case, where an edit that keeps the file's inode waits with the rename and one saved as a new file is not uploaded but held as `name-clash` against the old name, while the cloud copy keeps its old contents; Try again then sends the rename and the edit when the edit waits with the rename, or deletes the cloud copy under the old name when the file is gone or uploaded as a new record | `src/folder-sync/asset-operations.test.ts` |
| `reserved-path` | P | user | Row naming the root folder the app reserves, such as `__file__/`, and saying to move the file out of it or rename that folder, with Open folder | The hold clears when the file leaves that folder | `FAILURE_FIXTURES['reserved-path']` |
| `cloud-copy-damaged` | M | user | Row saying the cloud copy is damaged, with Download again and Report problem. It opens when the served bytes differ from the record, when a listed record's body still returns 404 after the fetch has backed off through the whole retry ladder, or when the cloud's digest of a completed upload differs from the parts the daemon sent and a second upload, when the daemon can start one, differs too. Report problem adds one line naming the check that failed for those three causes in turn, `failed check: download-digest-mismatch`, `failed check: download-not-found` or `failed check: upload-digest-mismatch`, or `failed check: not recorded` for a hold an older build opened | A hold from either download check clears when the cloud record's digest changes. A hold from the upload check clears when the record leaves that name or the listing. Download again releases any of them and re-derives by adoption, which never deletes | `FAILURE_FIXTURES['cloud-copy-damaged']` |
| `cloud-redirected` | M | user | Row saying the cloud sent the file in a way OpenKnowledge can't accept, with Download again and Report problem. It opens on the first redirect answer to an asset fetch, because the fetch sends the delivery header that forbids one, so a redirect is a contract error the daemon reports and never retries on its own. No bytes arrive, so it is kept apart from `cloud-copy-damaged` in the hold count | The hold clears when the cloud record's digest changes. Download again releases it and fetches once more | `FAILURE_FIXTURES['cloud-redirected']` |
| `cloud-removed-by-member` | P | user | Row saying the file was removed from the cloud, with Upload again and Open folder. It names an upload an older build started that ended because a member removed its unfinished entry (the cloud does not record whether that member was the uploader; uploads folder sync starts show no entry until they finish), or an upload that ended because the file it replaced was deleted in the cloud before it completed, or whose discard the cloud reported without a cause while the uploader had not removed the file, which includes a completion the cloud answered after the finished file left the brain (it was in the trash or permanently deleted), so the local file is kept and is not uploaded again on its own | Upload again releases the hold and uploads the file again; the hold also clears when the file leaves the folder | `FAILURE_FIXTURES['cloud-removed-by-member']` |
| `cloud-folder-deleted` | P | user | Row saying the file's folder was deleted in the cloud, with Upload again and Open folder. It names an upload that ended because its folder was deleted in the cloud, so the local file is kept and is not uploaded again on its own | Upload again releases the hold and uploads the file again; the hold also clears when the file leaves the folder | `FAILURE_FIXTURES['cloud-folder-deleted']` |
| `not-uploader` | P | user | Row saying another account started uploading this file, so it continues only when that account signs in on this device, with Upload with this account and Open folder. It opens when an upload record names an account other than the one signed in, checked before every create, status, part, complete and end call so no call is sent; when the cloud answers 409 because the signed-in account is not the one the record names, which also backs the path off; and when the cloud answers 403 because the account is not the upload's uploader, which keeps the record and the account it names, so the file is never continued or created again under the signed-in account. A record from before uploads carried an owner and whose upload already exists in the cloud opens it too, while one with no upload yet is stamped with the signed-in account | The hold clears when the account the record names signs in again, unless the cloud answered that very account with a 403, which only Retry clears. Retry releases it, stamps the signed-in account on a record that names none, and asks the cloud once more | `FAILURE_FIXTURES['not-uploader']` |
| `lost-access` | P | user | Row saying this account cannot add files to the project, and asking the user to sign in again or ask a project Owner for edit access, with Retry and Remove. Two producers open it. The daemon opens it, in either mode, when the cloud answers `brain-action-permission` to a file's create, status, part or complete call, or to the end call of that file's discard step; the upload record is kept until Retry or a file change. Desktop opens it on every staged file of a project whose cloud sign-in enters `access-lost`, after a credential loss or an `access-revoked` answer. Other end calls open no hold: an owed end that gets this answer is dropped, and a folder-wide end counts it as refused. A legacy 403 `forbidden` opens it only for a staged file (a staging daemon in upload-only mode) whose create the cloud refuses; that upload record is forgotten and nothing is sent for the file. A synced-folder daemon answers the same legacy 403 with `not-uploader` | A daemon-opened hold clears when the file changes or leaves the folder, and Retry releases it and asks the cloud once more. For a hold Desktop opened, signing in again is the recovery: the row stays until the next upload status the daemon reports for the file replaces it or Remove deletes the file, and Retry only answers "This file is syncing normally again", because the daemon holds nothing for it | `FAILURE_FIXTURES['lost-access']` |
| `changes-too-often` | P | user | Row saying the file changes too often to sync and when it last synced (or that it has not synced yet), with Try again and Show in folder; the tray lists it as changing too often to sync. It opens after the file outran five attempts in a row: an attempt counts when its digest, or the upload that followed it, is given up because the file changed. Before the fifth, each retry waits twice as long as the one before, starting at 2 seconds, and a change seen while waiting only notes the change. While held the daemon only looks at the file's size and modification time; it reads no bytes and sends no upload, create or discard call. A file over the upload cap never takes this row: its size refuses it first, so it shows the `too-large` row with the cap even while it keeps changing, and a file that grows past the cap while held moves to that row | The hold clears once the file has not changed for 60 seconds, or at once on Try again, and one fresh attempt follows with the count back at zero. A successful upload of the file also resets the count, so a file that changes now and then never holds. Deleting the file clears the hold. The count lives in memory, so a restart starts it again; a hold survives a restart and its quiet period starts again then | `FAILURE_FIXTURES['changes-too-often']` |
| `permission` | P | user | Row asking the user to check the file's permissions, with Open folder and Retry. EACCES, EPERM and EROFS open it on the first refusal, because no amount of retrying clears a real permission denial. EBUSY and ETXTBSY are the antivirus or indexer sharing violation, which usually clears on its own, so they climb the whole retry ladder first and only open the hold once it is exhausted. That count is consecutive refusals of this class on this subject, kept apart from the shared retry waits and retired when the daemon's own local read, move or write for that subject next succeeds, so every incident gets the whole ladder. A network outcome that settles nothing, such as a transient fetch, leaves the count where it is, because it tested neither the lock nor the permission. A stored-spelling check refused with EACCES or EPERM opens it too, and so does one that keeps meeting EBUSY or ETXTBSY past the whole retry ladder | Retry releases the hold and the wait armed with it, and the hold also clears when the file leaves the path. A hold the stored-spelling check opened also clears once the check succeeds or the path is ignored | `FAILURE_FIXTURES.permission` |
| `path-refused` | P | user | [Shared refusal copy](#exclusion-and-path-refusals), with "Open folder". It opens when an asset action's write target escapes the bound folder or the name is too long for the filesystem, and when the stored-spelling check meets a symlink loop or a name too long for the filesystem | The hold clears when the record or the file leaves that path. A hold the stored-spelling check opened also clears once the check succeeds or the path is ignored | `FAILURE_FIXTURES['path-refused']` |

## Not synced

Reasons a file local shows is not synced on this device. Each is a user-owned row naming the path
and the reason, kept per device: the path and reason never leave it. `NotSyncedError` carries the
reason when one travels through `classifyFailure`. The relay to the app and the tray carries them
like any other row; an app or tray older than the host shows a reason it does not know as a plain
not-synced row instead of failing.

The folder walk lists links (`symlink`) and withheld credentials (`secret-floor`, one row for a
credentials folder such as `.aws`) when the binding starts and again on each inventory pass, so a
change shows within one pass and a removed file's row clears there. A row stays while the folder
holding it cannot be read. A file the folder's ignore files already skip is not listed, and a path
that already has a document or file row keeps that row instead.

Each cloud listing checks every listed file and page against `.git`, the credentials paths and the
always-withheld folders, such as `node_modules` or an agent folder like `.claude` outside its skills,
before anything is written, and lists each one it will not write as `inbound-floor`. A `.key` file
counts as withheld unless the cloud recorded it as a ZIP container, such as a Keynote deck. Nothing
is downloaded, moved or replaced at those paths, and a file already on disk there keeps its bytes.
A row from this device's own folder at the same path, such as `secret-floor` for its own `.envrc`,
replaces the `inbound-floor` row, and the next listing that no longer shows the file clears it.
A cloud file in a `.git`, `.openknowledge`, retired `.open-knowledge` or retired `.ok` folder, at any depth, is still never
written, but it is not listed. A row an earlier version recorded for one is cleared when the binding
starts, also when it starts paused.

On Windows the same listing check also refuses every name Windows cannot hold: reserved characters
(`< > : " \ | ? *`), control characters 1 to 31, a trailing dot or space, a device name such as
`CON`, `COM0` or `LPT¹` with or without an extension, and a name over 255 characters, in any folder
of the path. Each is listed as `name-unsupported-here` and nothing is written for it: no download,
no staging file, no rename onto it. Every write target also refuses such a name, so a file or page
that reaches a write by another route is held instead of written. On macOS and Linux these names
land as they are.

A file or page the cloud refuses because another file, folder or page in its folder differs from it
only by letter case or Unicode form is listed as `name-clash`, naming that one; nothing is renamed
or numbered. On a disk that cannot hold both spellings, a cloud file is never written over a local
file spelled differently: the local file keeps its bytes and its row names the cloud file, and when
the bytes are the same the local file is taken as that cloud file under its own spelling, with no
row. Renaming a synced file or page to a case variant of its own name renames it in the cloud. When
the bytes are the same but that local file already belongs to another synced page, the cloud page is
not taken as it. While the other page has left the cloud, the cloud page waits with no row and lands
once that page's delete or rename moves the file away; while the other page is still in the cloud,
the cloud page is listed as `name-clash` naming that page until either page is renamed or the new
one is removed.

| Reason | Class | Owner | Presentation | Recovery | Fixture |
| --- | --- | --- | --- | --- | --- |
| `symlink` | P | user | Row saying the file is a link, which is not synced, with Show in folder and Dismiss | The row clears when the link leaves the folder or becomes a plain file | `FAILURE_FIXTURES.symlink` |
| `special-file` | P | user | Row saying the entry is a pipe, socket or device rather than a regular file, so it is not synced, with Show in folder and Dismiss; it is never opened or read | The row clears when the entry leaves the folder or a regular file takes its place | `FAILURE_FIXTURES['special-file']` |
| `inbound-floor` | P | user | Row saying the cloud file would land in `.git`, a credentials path or a folder OpenKnowledge never syncs, so it is not written to this computer, with Dismiss only, because the file is not on disk. A cloud file in `.git`, `.openknowledge`, the retired `.open-knowledge` or the retired `.ok` is not written either, but gets no row | The row clears when the cloud file is moved out of that path or removed. A row an earlier version recorded for a file in `.git`, `.openknowledge`, or the retired `.open-knowledge` or `.ok` is cleared when the binding starts | `FAILURE_FIXTURES['inbound-floor']` |
| `secret-floor` | P | user | Row saying the file looks like a credentials file, so it stays on this computer, with Show in folder and Dismiss. The row does not count toward needs-attention, so a folder whose only rows are these is up to date | The row clears when the file is renamed out of the always-withheld list or leaves the folder | `FAILURE_FIXTURES['secret-floor']` |
| `name-clash` | P | user | Row naming the file its name differs from only by letter case or Unicode form, with Open folder and Dismiss | The row clears when either is renamed or removed; a page's row clears once the local file is renamed or the cloud page no longer clashes and its retry succeeds | `FAILURE_FIXTURES['name-clash']` |
| `name-unsupported-here` | P | user | Row saying this computer cannot hold the file's name, with Dismiss only, because the file is not on disk | The row clears when the file is renamed in the cloud | `FAILURE_FIXTURES['name-unsupported-here']` |
| `lost-access` for an ordinary link create or repoint whose batch registration the cloud refuses with `can_edit` and `insufficient_role`, marked by `#importDiskLinks` | P | user | The same row as the page-create `lost-access` entry, with Retry and Open folder. The local link keeps its target and what it points to keeps its contents | Not held for a person: the coordinator sends the same account's unchanged link again after a jittered pause of 0.8 to 1.2 times a base that starts at one minute and doubles up to an hour, or once the signed-in account changes. The pause is held in memory, so the first registration after a daemon restart is sent at once. Retry sends it at once. A new local target, or a cloud change to the link, makes it eligible on an ordinary pass. The row clears when the link syncs, its target or the signed-in account changes, or it leaves the folder. The refused target is not kept across a restart either: a target changed while the daemon was stopped and refused again keeps the earlier row and incident | The daemon cases "reports a refused local link %s and preserves it for sync when edit access returns" and "Retry publishes a refused link after edit access returns without waiting for another scan" |

## Intentionally silent

Document-level paths that swallow a condition on purpose. None of them creates a stuck entry; each
names why, and what eventually covers it.

| Site | Class | Why it stays silent | Covered by |
| --- | --- | --- | --- |
| `#healStrandedDocs` re-bind failure | M | The stranded-document pass is opportunistic and bounded per tick, and a bind failure is a network condition that clears on its own | The next reconcile tick retries, and so does the first reconcile after a restart, because the document's recorded cloud revision still differs. The disk-lookup failure and a refused read beside it are not silent: both take `reconcile-doc` |
| `#healStrandedDocs` revision probe failure | M | The probe only decides whether a re-bind can be skipped, so a failed read costs a re-bind rather than correctness | The next reconcile tick retries, and so does the first reconcile after a restart, because the document's recorded cloud revision still differs |
| `enumerate` unlistable directory | P | One directory the walk cannot list must not abort the walk, and never justifies a cloud deletion | Only a stat of the exact path that answers `ENOENT` derives an unlink; the next tick re-walks |
| `#checkConflictFreshness` refusal | C | The versions the user was shown moved before Apply, so the resolution is stale | The bytes are preserved under `trash/resolve/`, the conflict sides and shape are refreshed, the row is re-announced and the command answers `stale` |
| Conflict resolution write not applied (`held`, `path-refused`, `folder-gone`, `disk-full`, `chosen-markers`) | P | The write that would apply the chosen version did not happen, so the command refuses instead of reporting success | `held` refreshes the sides and answers "changed on disk while the conflict was being resolved; reload the versions and try again."; `path-refused` answers "Refused a write to '<path>' while the conflict was being resolved."; `folder-gone` and `disk-full` answer that the file "was not written"; `chosen-markers`, a kept local version that must be written, or merged text, that still holds a complete conflict block on a document that still has a cloud binding, is declined before the chosen text is pushed or written and answers "was not resolved because the chosen text still contains a conflict block; remove the conflict markers and try again." The conflict is not cleared, so it can be resolved again. The same text is accepted when the file already holds the kept local version, and when the resolution creates a new cloud document because the binding is gone |
| `#admitObservation` superseded folder save | I | A save the watcher read is no longer the file's content because a newer save of the same file replaced it, so it is neither pushed nor raised as a conflict | The newer save is admitted; the superseded bytes are kept in `recovery_version` as `delayed-observation`, which the app does not show |
| `conflictContent` refused local read | P | Exclusion returns `null` before reading retained conflict sides. A containment refusal can return stored sides without raising a row | Resolve checks admission again: exclusion returns `path-refused` and preserves the original incident and custody; containment can replace the conflict classification with `path-refused` |
| `#initialScan` unreadable file | B | One unreadable file must not abort the scan of the folder | The inventory pass reads it once it is readable. A path the read refuses is not silent: it takes `initial-scan` as `path-refused` |
| `#initialScan` failed chunk | B | A chunk failure must not abort the rest of the folder | Per-op isolation inside the chunk already marks the affected documents. A document that has to wait for settling or a pause is not marked; the "Sync gated by settling or a pause" row says where it goes |
| `#withNewDirectoryContents` unreadable file | B | One unreadable file must not abort the rescan of a new directory, and a file that vanished before the read needs nothing. The rescan reads through `resolveDocTarget`, so a file swapped for a link, a folder or a loop after the walk is refused, logged with its refusal and skipped like the watcher's refusals | The inventory pass reads it once it is readable |
| `#ingestRescanned` failed chunk | B | A new directory's later chunk runs in its own queue turn, so its failure must not abort the other chunks | Per-op isolation inside the chunk already marks the affected documents, and a document that has to wait for settling or a pause goes where the "Sync gated by settling or a pause" row says; the inventory pass reads the rest |
| Sync gated by settling or a pause | I | New local activity started settling, or folder sync is paused, while a document's sync was starting, so the document waits rather than failing. This covers the gate check in `#admitOriginal` and the safety gate's own refusal | A local change (`batch-op`, `retry`, `command`) is carried into the next settled pass. A change at any other site is noted and runs again once settling ends, or at once if settling has already ended by the time the refusal is handled. During a pause, the gate records that a full rescan is owed, and the rescan runs when the pause is released |
| An ordinary local create or edit is refused because the account is missing at create target selection, or is missing or changes at original admission | M | The operation has not started and spends no recovery attempt | Once the folder’s owning account is available, ordinary inventory re-reads the refused file and sends any outstanding change through normal admission |
| An account refusal during startup mapping recovery, during a rename (including its destination create), or under another admission origin such as `create` when minting a page beside its settled text counterpart | M | Only an ordinary local create or edit starts an account wait. These callers keep the handling they had before it, and nothing retries them when the account returns | The inventory pass, once per file fingerprint, unless an earlier account wait for the same path brings the file back. Inventory does not send a fingerprint again while it still holds it, and it holds one only while each pass reaches the file and finds the same outstanding bytes: a file a pass does not reach before its read limit is sent again by the next pass that does. It also forgets every fingerprint it sent for a new coordinator for the folder, a settled full rescan, a released disk-space hold or a regained recovery capability, and forgets a file's when that file's name clash clears |
| `#movedDestinations` unreadable candidate or unlistable directory | M | A file the daemon cannot read, or a directory it cannot list, cannot be shown to hold the moved document, and neither can one `resolveDocTarget` refuses; the search logs the path and error, and a vanished entry is skipped without a log | The delete proceeds; once the file is readable, its add creates it as a new document |
| Rename pairing check, source folder cannot be listed | P | The daemon cannot tell whether the document's file is gone, and never guesses a move; the check logs the path and error once per batch and leaves the document's sync rows alone | The new file syncs as a new document and the source stays mapped; the unlistable folder is the `enumerate` row's case, and nothing is deleted because of it |
| Inventory pass, recording missing birth times | M | Recording a birth time only adds a second identity signal to a mapping that already matches its file, so a failed write must not fail the pass, show an error or read the file. The inventory pass collects such mappings among the documents it checks before its read budget stops it, and writes them in one transaction after its per-document checks; a failure is logged as `file-birth.unrecorded` with the document count | A later inventory pass, which resumes where the last one stopped, collects them again and retries. Until a birth time is recorded, live rename detection for that document falls back to the inode alone, as before birth times were recorded; a held review pairs it on the inode only while its bytes are unchanged, so a rename plus an edit is a delete and a create there. Why live detection keeps that fallback is under [Known residuals](#known-residuals). The rename-pairing Cloud-rig suite injects the failure at `inventory` with the document's path |
| Folder watcher non-regular file | P | FIFOs, sockets and devices are never watched. None of them is a document, and on macOS watching a FIFO blocks the daemon's event loop until something writes to it | Nothing to sync |
| `#readObserved` accounting | I | The read matches the current acknowledged file observation and base bytes, or the pending publication's staged identity and incoming bytes | The read is accounted; different bytes continue through local admission |
| `#clearDeliveredRecord` undecodable saved replica | M | The check only decides whether an open page's unconfirmed-push record can be cleared, and a saved replica it cannot decode cannot show that the cloud holds it | The record stays, so the next start replays the page, where `#hydrateReplica` keeps the bytes and warns |
| `#hydrateReplica` undecodable replica | M | A corrupt saved replica must not be read as an empty document or lost | Its bytes are kept in `recovery_version` with reason `opaque-replica:<seq>`, then the bind proceeds from the cloud copy and the local file through the normal three-way merge against the stored base. If the bytes cannot be kept, the bind is refused and the file stops with an `internal` row, leaving the replica in place. Only a bind that starts from the saved replica checks it; clearing a settled page's unconfirmed-push record also decodes it, and keeps the record when it cannot. A bind for a local edit starts from the cloud copy and later replaces the replica, which for a page with no unconfirmed push holds nothing the cloud copy and the stored base do not |
| `#folderGone` drop | P | The folder is missing, so propagating disk state would delete cloud content | Badge Paused with `folder-missing`; resumes when the folder returns |
| `#applyServerRename` stale generation | M | A newer local settlement already won the race | The next reconcile tick re-derives |
| Reconcile create of a file another page's mapping holds, while that page has left the listing | M | That page's delete or rename is still owed and moves the file away, so the new page waits for it rather than adding a second row for whatever holds that delete. The create is tried again after the pass's renames and deletes; one still waiting after that is logged at debug with its path and the other page's path | The pass in which the other page's delete or rename runs. Until then the delete waits on what holds or fails it, such as a new page in the listing that could not be read (its own row), an open conflict on the other page, including a publication held as one (its conflict row, cleared when the user resolves it), a path the folder does not admit, a missing folder (the `#folderGone` row), settling or a pause (the "Sync gated by settling or a pause" row), a skip in `DeleteSync` (the `DeleteSync` skipped rows, or a `write-target-refused` notice), or an error in the delete (the other page's `reconcile-doc` row) |
| `#rebuildDoc` on a file another page's mapping holds | M | Rebuilding onto it would map one file to two pages, and the other page's delete would then remove the page from the cloud | The next reconcile: folder repair runs one right after its rebuilds, and after a single-page repair the next scheduled safety reconcile does. While the other page has left the cloud, it lands the page as the row above says; while that page is still in the cloud, it lists the page as `name-clash` naming that page |
| `CreateCollisionResolver` refused | P | The suffixed target is excluded or would leave the bound folder | Excluded suffix admission throws `DocumentAdmissionRefused`; containment uses `write-target-refused`. Both classify as `path-refused` with the [shared refusal copy](#exclusion-and-path-refusals) |
| `DeleteSync` skipped `no-custody-base` | M | The daemon never owned this document, so it has nothing to delete | The inventory pass re-ingests the file if it is still on disk |
| `DeleteSync` skipped `identity-fence` | M | The path is now bound to a different document | The next batch handles the current binding |
| `DeleteSync` kept `delete-lost-to-edit` | I | The other side has a newer edit, so the delete is abandoned safely | History row plus one toast; never attention |
| `#importDiskLinks` local delete lost to a cloud repoint | I | The link was deleted on disk, but its target changed in the cloud since the last sync | Once the link is back on disk at the cloud target, a `link-delete-lost-to-change` history row and toast explain the restoration |
| `#importDiskLinks` link delete refused | I | The cloud refused a link delete made on disk, by a 403 when the delete is registered or a refused outcome when it runs, so the link is still in the cloud | The link comes back with the cloud's target and the delete is not sent again. Once the link is back on disk, a history row plus one toast names the path: `link-delete-workspace-read-only` when the workspace being read-only is the only blocker, otherwise `link-delete-refused`. A refusal on a [link still present on disk](#not-synced) in the same pass does not stop the delete. A transient failure keeps the deletion and retries it |
| `CreateCollisionResolver` suffixed | I | The cloud already had this name, so the local file was renamed aside | History row plus one toast; never attention |
| `#quarantineBlocks` skip | C | Writing cloud conflict markers to disk is the harm this prevents | `cloud-conflict-markers` row; self-clears when the markers are gone |
| `#resolveWriteTarget` refusal | P | The write would leave the bound folder | `path-refused` row with Open folder |

## Known residuals

Windows that are narrowed but not closed. Each row names what can still be lost and what would
close it.

| Window | Class | What can still happen | What would close it |
| --- | --- | --- | --- |
| Live rename detection, an inode match with an unknown birth time | M | When the mapping recorded no birth time or the file reports none, `rename-detect.ts` pairs an unlink and an add on the same inode in one batch, or an add with a vacated mapping on its inode, even when the bytes changed. A delete and an unrelated create that reuses the inode are then a rename, whether they land in one batch, the create comes first and pairs through the vacated mapping, or the unlink comes alone and `#movedDestinations` finds the new file on disk, and the new file takes over the deleted document's cloud identity. A held review does not pair it: `settled-plan.ts` needs both birth times known and equal, or unchanged bytes. The live path stays lenient because the stricter rule turns a rename plus an edit into a delete and a create wherever a birth time is missing, and one stays missing outside the backfill window: on a file system that reports none, and after upload settlement when the file moved after settlement read it, since `#observedBirth` stats the read path again and records no birth time when the file is gone from it. The rename-pairing Cloud-rig suite pins those moves as renames, and three of its upload-settlement cases fail under the stricter rule | Upload settlement keeping the birth time of the file it observed, then requiring known, equal birth times or unchanged bytes in both inode tiers of `rename-detect.ts`, as `settled-plan.ts` does |
| `resolveDocTarget` directory swapped out and back around the read, on Linux and Windows | P | The read checks the real path, opens the file, compares the opened file with the one it checked and checks the real path again after reading. A directory on the path swapped for a link out of the folder after the first check, and swapped back before the second, brackets a read that every check accepts. On macOS the open uses `O_NOFOLLOW_ANY`, which refuses a link anywhere on the path, so the window is closed there | Checking the opened handle's own path: `readlink` of `/proc/self/fd/<fd>` on Linux, `GetFinalPathNameByHandle` on Windows |
| Folder watcher refusal | P | Two drop points, and no row opens at either. The watcher skips an event whose path resolves outside the bound folder before reading anything, which is how a synced file replaced by a link out of the folder looks, so its unlink is not taken as a deletion either. It also drops an event whose read `resolveDocTarget` refuses or cannot finish, and logs the path with the refusal or the cause | The watcher raising the `path-refused` row itself. Until then the row opens at the next start, the next cloud change to that document, Retry, and the inventory pass reads an unreadable file again |
| `Trash.recover` by path | P | Three callers move a file into the trash by path: Use the cloud version on a document the cloud deleted, `DeleteSync.applyRemoteDelete` for a cloud delete, and the asset lane. When only the last path component was swapped for a link, the rename moves the link and nothing outside the folder moves. When a directory above it was swapped for a link out of the folder, rename(2) follows that link, so the file it reaches outside the folder is moved into the trash, and when the trash is on another volume the fallback copies it and removes the original. Nothing is sent to the cloud | Moving the file through directory handles opened without following links (`openat` and `renameat` per component), which Node does not expose, so it needs a native helper |
| `DeleteSync.applyRemoteDelete` compare | P | Before trashing a file for a cloud delete, the fence reads it by path to compare with the last synced version. A link swapped in makes the compare see outside bytes and keep the file. The bytes are compared, never sent | Reading through `resolveDocTarget` |
| Legacy Unicode twins in a cloud folder | M | Two pages, or two folders, in one cloud folder whose names differ only in Unicode form, a pair left from before the cloud refused such names, make every path at or below them answer the snapshot `unavailable`, which no lane can tell apart from a read that is still settling. A page create, delete or rename there spends the retry budget with the stored detail "could not be read settled in the cloud, because it is still settling or because two pages or folders on its path have names there that differ only in Unicode form" and then stops; an attachment change there stays `retrying`; a link change waits; and a review that touches such a path goes stale with "the cloud copy could not be checked". None of these reach the cloud while both are there. Renaming or deleting one of the two in the cloud clears the answer | A snapshot answer that names the contested path and both items, so each lane can show a row for it instead of retrying |
