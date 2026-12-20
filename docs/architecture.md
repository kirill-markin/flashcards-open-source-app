# Architecture

## System overview

```
Web browser          -> Cloudflare -> app.<domain>   -> CloudFront + S3 web SPA
Admin browser        -> Cloudflare -> admin.<domain> -> CloudFront + S3 admin SPA
Browser/native auth  -> Cloudflare -> auth.<domain>  -> API Gateway -> Auth Lambda -> Cognito
Web/iOS/Android API  -> Cloudflare -> api.<domain>   -> API Gateway -> backend Lambda -> Postgres
AI chat              -> api.<domain> backend Lambda -> detached chat worker Lambda -> model provider APIs
MCP clients          -> Cloudflare -> mcp.<domain>   -> API Gateway -> MCP Lambda -> Postgres
Agent bootstrap      -> Cloudflare -> auth.<domain>  -> Auth Lambda -> Cognito EMAIL_OTP -> API key
Apex fallback        -> Cloudflare -> <domain>       -> CloudFront redirect -> app.<domain>
```

- `app.<domain>` serves the web SPA from `apps/web`, and `admin.<domain>` the admin SPA from `apps/admin`; both derive their API and auth hosts from the current hostname.
- `auth.<domain>` (`apps/auth`) owns sign-in: email OTP, Apple and Google, session and token refresh, agent OTP bootstrap and the OAuth authorization server for MCP.
- `api.<domain>` (`apps/backend`) serves the human app API, sync, AI chat and the machine-facing agent API; `mcp.<domain>/mcp` serves the same tool inventory over MCP.
- The apex `<domain>` is an optional CloudFront redirect to `app.<domain>`.

The CDK app in [`infra/aws`](../infra/aws/README.md) provisions all of it, including networking, the database, monitoring, backups and CI/CD roles; [`api-gateway.ts`](../infra/aws/lib/gateways/api-gateway.ts) and [`auth-gateway.ts`](../infra/aws/lib/gateways/auth-gateway.ts) show which Lambdas sit behind each host. The backend, auth and migration Lambdas run in the VPC; Postgres (RDS) sits in private subnets.

## Database roles

- The migration runner connects as the database owner and is the only component that applies schema migrations and views; it then configures the runtime role passwords.
- `backend_app` is the runtime role for `apps/backend`; its row-level-security policies are the canonical runtime policies for app data in `org`, `content`, and `sync`.
- `auth_app` is the narrower runtime role for `apps/auth`, limited to the auth and bootstrap paths.
- `reporting_readonly` is the read-only role for admin reports and operators ([analytics DB access](analytics-db-access.md)).
- Older migrations still mention the removed shared `app` role; it is not a runtime role, and new migrations must not depend on it.

## Authentication model

- Production auth verifies Cognito ID tokens; local dev can run with `AUTH_MODE=none` ([`.env.example`](../.env.example)). The account id is a product-owned surrogate, not the Cognito subject ([auth service](auth-service.md)).
- Browser sign-in ends with signed session cookies on the shared cookie domain plus session refresh; native clients receive tokens in JSON and refresh them through the auth service.
- Agents authenticate through the auth service's OTP endpoints and receive a long-lived API key (`Authorization: ApiKey ...`) that stores its own selected workspace, independent of the human session selection. MCP clients use OAuth against the same auth host.
- The backend always runs request auth before loading app data, and the first authenticated request provisions the account's profile and a selected workspace ([`ensureUser.ts`](../apps/backend/src/auth/ensureUser.ts)).

## Client storage

Each client keeps its local source of truth and syncs it: the web app in IndexedDB, iOS and Android in SQLite. The web app loads `/me`, resolves the selected workspace and persists cloud-link metadata locally before it syncs.

## Offline-first sync

The sync contract is the same across web, iOS, and Android:

1. Write locally first.
2. Add a record to the local outbox.
3. Push pending operations to `POST /v1/workspaces/:workspaceId/sync/push`.
4. Bootstrap hot current state from `POST /v1/workspaces/:workspaceId/sync/bootstrap` when the workspace has not been hydrated locally yet.
5. Pull hot-state deltas and opted-in [Undo state](#pull-and-reconciliation) from `POST /v1/workspaces/:workspaceId/sync/pull`.
6. Pull raw, append-only Review and [private Practice history](#private-review-data) from `POST /v1/workspaces/:workspaceId/sync/review-history/pull` in the background.
7. Advance each local cursor with the data it covers. Keep unacknowledged writes for retry and handle permanent rejections per operation.

Implemented sync behavior:

- Operations are scoped to a workspace and an installation's workspace replica ([sync identity model](sync-identity-model.md)).
- Push is idempotent through `sync.applied_operations_current` and processed in batches rather than one transaction per operation.
- Card content, decks and workspace scheduler settings use [last-writer-wins](../apps/backend/src/sync/conflicts/lww.ts). [Schedule and hold conflicts](#schedule-and-hold-conflicts) have separate rules.
- Review events are append-only and deduplicated by `(workspace_id, replica_id, client_event_id)`. Live and historical submissions both use the normal push contract; for `review_event` operations, `clientUpdatedAt` must equal `payload.reviewedAtClient`.
- Hot sync uses `sync.hot_changes` to identify mutable rows and reads their current values from canonical tables. Scheduled Review history advances independently by `content.review_events.review_sequence`.
- Progress uses the local date at answer time for daily activity. Review-time estimates use gaps between client review timestamps per installation.

### Private review data

The [study modes](fsrs-scheduling-logic.md#review-queue-presentation) share the ordinary outbox. The server derives the owner from authentication. [Migration 0277](../db/migrations/0277_review_modes.sql) restricts holds and Practice answers to that owner within an accessible workspace. See [study actions](#study-actions-and-undo-v1) for current writes and [transfers](#effective-history-and-transfers) for ownership changes.

- **Review Later** uses a personal hold per card. The legacy write is a `review_deferral` upsert. The [server](../apps/backend/src/sync/reviewDeferrals.ts) checks the last review and maintenance revision observed at the tap to distinguish a reset from a tag edit. Competing taps on the same schedule use last-writer-wins. Hot sync publishes each owner's hold or tombstone under an opaque ID. A shared card change can invalidate another member's hold without exposing it. Expiry needs no write.
- **Hot reads** opt in with `includeReviewDeferrals` on bootstrap and pull. An upgraded client can add `reviewDeferralsOnly` to bootstrap to fetch the owner's paged snapshot at a fixed hot watermark without advancing the ordinary cursor. A duplicate legacy receipt can refer to an applied or ignored tap. Reconcile against the canonical pull or snapshot, preserving newer pending taps.
- **Practice** stores a private answer per rating. The legacy write is a `practice_answer` append. The [write](../apps/backend/src/sync/practiceAnswers.ts) deduplicates by attempt UUID and credits the answer's local date separately from scheduled reviews. Only a newly committed attempt can trigger the server-derived `practice_answered` event. The opt-out for client-reported analytics does not suppress it. A progress reset leaves attempts and active dates intact.
- **History reads** add `afterPracticeSequenceId` (initially zero) alongside `afterReviewSequenceId` on [review-history/pull](../apps/backend/src/sync/replication/reviewHistory.ts). `hasMore` governs Review alone. Save each page of `practiceAnswers` together with `nextPracticeSequenceId` and completion from `practiceHasMore` per verified owner and workspace. Resume until the full history is available offline, even if Review was already complete. Merge local and received copies by attempt ID.
- **Progress** [summary and series](../apps/backend/src/progress/reports/index.ts) track raw Review and Practice sequences separately. Also check `cancellationSequenceId` in each workspace's `reviewHistoryWatermarks` entry. [Undo](#pull-and-reconciliation) can change either total without advancing either answer cursor.
- **Compatibility** keeps private rows out of responses to clients that omit the opt-ins. Those clients can still grade a held card. If an older server omits `reviewDeferralsIncluded` or the Practice history fields, the response cannot confirm completion of that private sync. Ordinary sync can continue.

Guests and signed-in users read account preferences through `GET /v1/me` and update individual values through [`PATCH /v1/me/preferences`](../apps/backend/src/routes/system/account/accountPreferences.ts). Omitted Review and Practice preferences keep their values. Under **Advanced**, **Later** controls visibility in both modes and sets the Review delay in hours and the Practice delay in minutes. **Practice** edits the four rating delays in minutes and the same Practice Later value. The API stores positive whole seconds. Hiding Later preserves the delays, and timing edits affect only future taps.

### Study actions and Undo v1

The [wire schemas](../apps/backend/src/sync/studyActions/contract.ts) define the opt-in.
[Migration 0285](../db/migrations/0285_study_actions.sql) defines the ledger. Only new
`study_action` writes create [Undo entries](fsrs-scheduling-logic.md#undo). There is no history backfill.

Roll out the schema and backend support before enabling updated web and native clients.
Older clients retain their existing write contracts. Without the cancellation stream,
their local totals from raw history can differ from server reports. Watch and agent grades
also stay outside the stack.

#### Push

Use one ordinary `sync/push` operation per tap. For an upgraded Review rating this replaces
**both** the card snapshot and the Review append. Similarly replace the standalone hold or
Practice append. Continue to queue unrelated edits separately. Here is a batch with all
four kinds and an Undo of the last tap.

```json
{
  "installationId": "89bdccb5-19c9-4c28-adbe-a57cc38c8378",
  "platform": "web",
  "operations": [
    {
      "entityType": "study_action", "action": "append",
      "entityId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
      "operationId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
      "clientUpdatedAt": "2026-12-20T09:00:00.000Z", "dependsOnOperationId": null,
      "payload": {
        "version": 1, "kind": "review_rating", "cardId": "cffa0edf-5324-4e8a-a7bb-9b1be4fe238e",
        "filter": {"kind": "allCards"}, "maintenanceRevision": 0, "rating": 2, "timeZone": "Europe/Paris",
        "beforeSchedule": {
          "dueAt": null, "reps": 0, "lapses": 0, "fsrsCardState": "new", "fsrsStepIndex": null,
          "fsrsStability": null, "fsrsDifficulty": null, "fsrsLastReviewedAt": null, "fsrsScheduledDays": null
        },
        "afterSchedule": {
          "dueAt": "2026-12-20T09:10:00.000Z", "reps": 1, "lapses": 0, "fsrsCardState": "learning",
          "fsrsStepIndex": 1, "fsrsStability": 2.3065, "fsrsDifficulty": 2.11810397,
          "fsrsLastReviewedAt": "2026-12-20T09:00:00.000Z", "fsrsScheduledDays": 0
        }
      }
    },
    {
      "entityType": "study_action", "action": "append",
      "entityId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
      "operationId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
      "clientUpdatedAt": "2026-12-20T09:01:00.000Z", "dependsOnOperationId": null,
      "payload": {
        "version": 1, "kind": "review_later", "cardId": "3ebe8ec8-c3bc-4140-a696-b89b0ca6c5a5",
        "filter": {"kind": "deck", "deckId": "2a79610a-b3a5-43bc-9514-4cb09cab3336"},
        "maintenanceRevision": 0, "fsrsLastReviewedAt": null, "deferredUntil": "2026-12-20T11:01:00.000Z"
      }
    },
    {
      "entityType": "study_action", "action": "append",
      "entityId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
      "operationId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
      "clientUpdatedAt": "2026-12-20T09:02:00.000Z", "dependsOnOperationId": null,
      "payload": {
        "version": 1, "kind": "practice_rating", "cardId": "aac4881f-2844-4bfc-b7a1-069abd070e96",
        "filter": {"kind": "tags", "tags": ["Travel", "Verbs"]},
        "sessionId": "a2f6dce1-f142-49ac-b887-57aa56b11a6d", "delaySeconds": 60,
        "rating": 0, "timeZone": "Europe/Paris", "shownEarly": false
      }
    },
    {
      "entityType": "study_action", "action": "append",
      "entityId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4",
      "operationId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4",
      "clientUpdatedAt": "2026-12-20T09:03:00.000Z", "dependsOnOperationId": null,
      "payload": {
        "version": 1, "kind": "practice_later", "cardId": "b41874cb-63b0-4b50-a103-039f341be461",
        "filter": {"kind": "catalogImport", "importId": "136329f5-2970-43bf-8709-2baedcbd972c", "title": "Cities"},
        "sessionId": "4336bd68-27f0-4fe9-8ef2-e6bd17c29e44", "delaySeconds": 1500
      }
    },
    {
      "entityType": "study_undo", "action": "append",
      "entityId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4",
      "operationId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
      "clientUpdatedAt": "2026-12-20T09:03:05.000Z",
      "dependsOnOperationId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4",
      "payload": {"version": 1, "targetActionId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4"}
    }
  ]
}
```

- Generate one fresh lowercase UUID per operation. For actions, `operationId = entityId = actionId`.
  Use that UUID for both `reviewEventId` and `clientEventId` in Review or `attemptId` in Practice.
  For Undo, `entityId = payload.targetActionId`. Derive workspace, owner and replica from the
  authenticated sync context. A different installation of that owner can undo.
- `clientUpdatedAt` is the tap time in UTC with milliseconds. It supplies the answer time.
  After duplicate lookup, check each new action or Undo with `studyTapTimeSchema`
  against server time. Reject taps more than five minutes ahead. Keep admitted tap
  times unchanged, including offline actions already too old for Undo.
  Ratings are 0–3 in Again, Hard, Good, Easy order. Preserve the actual filter, including
  an empty tags selection. Keep the four filter variants distinct across platforms.
  Keep live Practice timer snapshots keyed locally by action ID for [session restoration](fsrs-scheduling-logic.md#undo).
- Serialize the outbox in creation order across batches and retries. Under the existing
  [workspace lock](../apps/backend/src/sync/replication/changes.ts), process in array order.
  A non-null `dependsOnOperationId` requires a successful earlier study operation on this
  replica, owner, workspace and card. Chain pending changes to the same card, including
  grade → Undo → regrade. The regrade has a new ID, the Undo operation ID as dependency
  and the restored schedule as its before-state. Keep the dependency through retries.
  Prove success from the durable action or cancellation joined to its action. A missing,
  rejected or mismatched dependency rejects its descendants even across pushes.
- Validate addressable items independently. Commit each accepted operation's effects,
  ledger and `sync.applied_operations_current` receipt together. Reject conflicts before
  emitting analytics or retaining partial writes. Exact replay, including after Undo or
  receipt expiry, returns `duplicate` with the original hot ID. Match authenticated scope,
  replica, type, IDs, time, dependency and normalized payload. Reject ID reuse with
  different data, competing Undo IDs and adoption of a pre-existing raw answer.

Example `operations` results from an accepted Undo and a competing request, respectively.

```json
[
  {"operationId":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1","entityType":"study_undo","entityId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4","status":"applied","resultingHotChangeId":null,"error":null},
  {"operationId":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2","entityType":"study_undo","entityId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4","status":"rejected","resultingHotChangeId":null,"error":"Target aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4 is already cancelled"}
]
```

`resultingHotChangeId` identifies the card change for Review grades, the hold change for
Review Later and the corresponding restores. It is null for Practice and rejection.
Only `applied` and `duplicate` acknowledge study writes. A `rejected` item has no receipt.
Retire it and its dependent provisional changes, surface the reason and reconcile the
card, hold, stack and effective history from canonical data. Preserve unrelated pending
edits and raw committed answers. Never upload a rejected provisional answer via history
import. Keep unacknowledged writes on transport failure.

#### Schedule and hold conflicts

- Require an active, undeleted card. For Review send the last observed
  `metadata.maintenanceRevision` (zero if absent). Use the existing deferral basis and
  reset checks, allowing intervening tag maintenance. A dependent Review can use its
  proven predecessor's `result_revision` for the change that predecessor made. Never
  advance a stale basis merely because a Practice or unrelated operation succeeded.
- Upgraded clients mark every ordinary edit or deletion of an existing card with
  `"contentOnly": true` beside `operationId` on a full `card` upsert. Keep the marker
  through retries. Validate the marker with `studyCardEditMarkerSchema` alongside
  the existing snapshot schema. Reject malformed or misplaced markers, combinations
  with `statusOnly`, and marked writes to missing cards. Under the workspace lock,
  resolve content and deletion normally but always retain the current nine schedule
  fields, even without a fence or after a rejected grade in the same batch. Reconcile
  the edit from the canonical card and preserve this rule on local overlays. Keep
  creates and imports separate with their original schedule before any provisional
  tap. They and legacy snapshots omit the marker. Use `statusOnly` for status changes.
- Compare all nine schedule fields against the locked card before grading and against
  the stored after-state before Undo. Compare instants at UTC millisecond precision,
  nulls explicitly, counters, state and step exactly, and both memory numbers to eight
  decimal places. A learned before-state can have a null `dueAt`. Restore it exactly.
  The computed after-state requires a due timestamp. Verify it against one FSRS
  transition at the tap time. Reject divergence with the card ID and mismatched
  fields. Preserve exact canonical values in the ledger payload, projecting timestamps
  to milliseconds on the wire. Undo writes only the prior schedule and advances
  sync metadata. Never revert content, tags, status, settings or media.
- Capture the owner's effective previous hold deadline and the previous and resulting
  deferral operation IDs on both Review kinds. Preserve clears and expiration. Check
  the resulting lineage on restore. Publish a newer hold or tombstone on the restored
  basis, retaining the previous logical lineage for repeated Undos of one card.
  Never revive another member's hold. A losing Later is rejected.
- On Review grade and its Undo advance the maintenance and hold invalidation revisions
  and monotonically upsert `content.study_card_fences.fenced_at` with the tap cutoff.
  Once fenced, keep the canonical schedule on ordinary full snapshots, including
  future-dated edits. Merge eligible content and publish corrections. Apply a fresh
  legacy Review event once via the existing post-reset scheduling path, checking the
  fence, reset and latest review cutoffs. Keep legacy history and retries intact.
- Call `content.invalidate_study_actions(workspace, card, reason)` under the lock.
  Use `other_reviewer` for a study grade or its restore, `external_review` for an
  independent schedule change (including legacy, watch or agent grades),
  `external_hold` for an independent personal hold change, and `inactive` or `reset`
  for deletion/suspension or progress reset. Schedule and hold conflicts invalidate
  affected Review restores. Inactivity and resets cover both modes. Invalidation
  alone never cancels an answer.

#### Pull and reconciliation

Add `study` to `sync/pull` even with no hot changes. The example response shows a
workspace with one cancelled Review and one remaining action.

```json
{
  "installationId": "89bdccb5-19c9-4c28-adbe-a57cc38c8378", "platform": "web",
  "afterHotChangeId": 47, "limit": 100, "includeReviewDeferrals": true,
  "study": {"version": 1, "afterCancellationSequenceId": 0}
}
```

```json
{
  "changes": [], "nextHotChangeId": 47, "observedHotChangeId": 47, "hasMore": false,
  "reviewDeferralsIncluded": true,
  "study": {
    "version": 1,
    "stack": [{
      "position": 2, "actionId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
      "occurredAt": "2026-12-20T09:02:00.000Z", "previousDeferredUntil": null,
      "payload": {
        "version": 1, "kind": "practice_rating", "cardId": "aac4881f-2844-4bfc-b7a1-069abd070e96",
        "filter": {"kind": "tags", "tags": ["Travel", "Verbs"]},
        "sessionId": "a2f6dce1-f142-49ac-b887-57aa56b11a6d", "delaySeconds": 60,
        "rating": 0, "timeZone": "Europe/Paris", "shownEarly": false
      }
    }],
    "cancellations": [{"sequenceId": 81, "kind": "review_rating", "actionId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"}],
    "nextCancellationSequenceId": 81, "cancellationsHaveMore": false
  }
}
```

- Each page replaces the confirmed [personal stack](fsrs-scheduling-logic.md#undo).
  Read `content.study_action_stack ORDER BY position` and cancellations in one snapshot.
  Position 1 is the newest server-accepted action, even if its device clock is ahead.
  Preserve gaps when overlaying pending actions above confirmed slots. Each new action
  displaces the last slot. At Undo processing time, check the target ID against the
  first eligible row under the workspace lock.
- Page `content.study_cancellations` by workspace and `cancellation_sequence > afterCancellationSequenceId`
  ascending, at most `limit` (maximum 500), independently of `hasMore`. Return the last
  emitted sequence, or echo the input on an empty final page. Validate the response's
  `study` with `studyPullPageSchema({ study, limit })` using the originating request
  before advancing any study state. Persist cancellations by action ID
  and their cursor together per verified owner and workspace. Drain both flags. Shared
  Review ratings follow shared Review history. The other three kinds are owner-only.
  Apply cancellation even before its raw answer arrives and invalidate progress caches.
- Start at zero for existing caches, fresh bootstrap, cursor loss or identity changes.
  Bootstrap uploads must use the card basis before pending study writes and exclude
  pending study answers from history imports. Push those operations in order through
  ordinary sync. After bootstrap always issue the opted-in hot pull from its watermark. For
  `SYNC_BOOTSTRAP_REQUIRED` rehydrate, retain pending work and replay cancellations from
  zero. Never skip cancellation pages because another cursor is current. Resetting card
  progress leaves history and cancellations intact. After rejection rebootstrap if the
  canonical card or hold is behind the saved cursor. Overlay only surviving pending work.
- Omit `study` in both directions for legacy clients. Reject unsupported request versions
  as invalid sync input. A missing or incompatible response cannot establish support or
  advance study state. Never downgrade a pending study write into legacy writes.

#### Effective history and transfers

Undo appends a cancellation and preserves raw answers for replication and deduplication.
Use `content.effective_review_events` and `content.effective_practice_answers` for
learning history and progress. Anki progress exports use effective Review history.
[Reporting](../db/migrations/0286_study_progress.sql) uses the restricted
`analytics.effective_practice_answers` projection for Practice and excludes
`analytics.cancelled_study_events` when counting answers from analytics events.

Cancelling a rating rebuilds the learner's original local day across workspaces in
the same transaction. Serialize changes by learner and date. Remove the active day
only if no answer remains in either mode. Leaderboard snapshots reflect corrections
on refresh.

[Guest transfers and account merges](../db/migrations/0287_study_action_ownership.sql)
preserve action and answer IDs, remap ownership and replica references under ordered
workspace locks and assign fresh sequence positions to transferred attempts and
cancellations for destination discovery. Rebuild days from `progress.effective_study_answers`.
Move fences and hold lineage with the card or invalidate incompatible restores explicitly.
Shared Review cancellations survive erasure of the private stack. See [guest demo cleanup](demo-card.md#guest-upgrade).

### Explicit card status edits

For a suspension or reactivation, Web, iOS, and Android send a normal `sync/push` card `upsert`
with `statusOnly: true` beside `operationId`. Keep the full existing card payload and set
`payload.status` to `suspended` or `active` and `payload.deletedAt` to `null`. The `entityId` and
`payload.cardId` must be identical hyphenated UUID strings. Here is one item in `operations`.

```json
{
  "entityType": "card",
  "entityId": "cffa0edf-5324-4e8a-a7bb-9b1be4fe238e",
  "action": "upsert",
  "operationId": "ec69c2d8-f879-4de1-95d3-3af18fe7f044",
  "clientUpdatedAt": "2026-11-28T09:30:00.000Z",
  "statusOnly": true,
  "payload": {
    "cardId": "cffa0edf-5324-4e8a-a7bb-9b1be4fe238e",
    "status": "suspended",
    "frontText": "What is the capital of Spain?",
    "backText": "Madrid",
    "tags": [],
    "createdAt": "2026-11-27T07:15:00.000Z",
    "deletedAt": null,
    "dueAt": null,
    "reps": 0,
    "lapses": 0,
    "fsrsCardState": "new",
    "fsrsStepIndex": null,
    "fsrsStability": null,
    "fsrsDifficulty": null,
    "fsrsLastReviewedAt": null,
    "fsrsScheduledDays": null
  }
}
```

The server orders explicit status edits independently of the card snapshot, using the usual
last-writer-wins version. A winning status-only edit publishes the canonical content and schedule
with a newer pull timestamp. Ordinary snapshots resolve content and deletion against
the snapshot version. Schedule writes follow the [study conflict rules](#schedule-and-hold-conflicts).
An explicit status in a winning snapshot also has to win the status comparison.
Omit `statusOnly` for ordinary snapshots and omit `payload.status` when they carry no explicit
status edit.
Malformed markers or payloads fail the request with `400 SYNC_INVALID_INPUT`. Different valid
card IDs produce a per-operation `rejected` response.

| Push result | `resultingHotChangeId` |
| --- | --- |
| `applied` | The new card change, including when a newer version reaffirms the current status. |
| `ignored` | The latest available card change if the operation lost or the card is tombstoned. `null` if the card or its change is absent. |
| `duplicate` | The ID recorded for that operation on its first acknowledged push, including `null`. |
| `rejected` | `null`. The operation was invalid and is not recorded as acknowledged. |

Keep the optimistic status separate from the last canonical card. Retire the corresponding outbox
entry on `applied`, `ignored`, or `duplicate` and reconcile through canonical hot pull from the
last applied cursor. The ACK ID is informational. A hot pull may already represent a newer write to
that card. Use the canonical card even when its stamp matches the optimistic local stamp or is
older than an ignored optimistic edit. If the winner is behind the cursor and the client lacks the
canonical state, or the cursor has expired, hydrate from bootstrap. Respect tombstones and missing
cards, and preserve any newer pending local intent when replacing the acknowledged optimistic status.

### Client media transfer

Client card content and media byte transfer are intentionally separate:

- Card Markdown references media as `fcasset:<mediaAssetId>`. A card references a workspace-scoped `content.media_assets` row, which enforces access and points to a deduplicated backend-internal `content.media_blobs` row.
- Clients read `media_assets` rows through sync pull/bootstrap when they opt into `includeMediaAssets`, but create or update them only through the media upload API, never the JSON sync outbox.
- File bytes move only through short-lived signed upload/download URLs the backend authorizes. They are transport credentials, not persisted user content; public CDN delivery is a possible later optimization.
- Upload/download queue rows and a local cache keyed by blob `sha256` are local operational state and are not synced as user content.

## Scheduling architecture

- FSRS state is persisted on the card row and the workspace scheduler settings. Review submission is compute-on-write (append the review event, recompute and store the card schedule, emit sync changes); review eligibility is compute-on-read. There is no background scheduler worker.
- Backend, iOS, and Android maintain mirrored scheduling logic; the web app reuses the backend module [`apps/backend/src/scheduling`](../apps/backend/src/scheduling/index.ts) directly. The rules are in [FSRS scheduling logic](fsrs-scheduling-logic.md).

## AI chat architecture

- Chat is server-owned: the backend owns session ids, run state, transcript history, run execution, cancellation, and recovery, stored in Postgres under the `ai` schema. Every first-party client uses the same backend surface ([`handlers.ts`](../apps/backend/src/chat/http/handlers.ts), [`contract.ts`](../apps/backend/src/chat/http/contract.ts)).
- `POST /v1/chat` creates a persisted run and asynchronously dispatches the detached worker; `GET /v1/chat` reads the persisted snapshot and is the canonical recovery path for run progress.
- A chat attachment is a file of its session: bytes in the media assets bucket, a row in `ai.chat_files`, and a reference in the transcript ([`chatFiles`](../apps/backend/src/chatFiles/index.ts)).
- The model-facing tools come from the shared agent tool registry, apart from the generated-image tool the chat appends itself for a signed-in run ([agent tool surfaces](agent-tool-surfaces.md)).

## Agent API architecture

The machine-facing API is intentionally narrower than the human app API. Discovery starts at `GET /v1/` (also `GET /v1/agent`); the route list is [`routes/agent.ts`](../apps/backend/src/routes/agent.ts) plus the discovery and document-probe routes in [`routes/system/index.ts`](../apps/backend/src/routes/system/index.ts), and how the routes relate to MCP and the in-app chat is [agent tool surfaces](agent-tool-surfaces.md). The SQL dialect is not full PostgreSQL but a constrained contract implemented in `apps/backend/src/aiTools`.

## Security model

- Cloudflare is the public DNS and edge TLS layer; RDS is private and reachable only from the VPC; Lambda functions connect with dedicated security groups and per-service secrets.
- Browser session-authenticated unsafe API requests require CSRF validation plus allowed-origin checks. The backend derives the CSRF token from the session JWT with a dedicated secret, so CSRF needs no database state.
- PostgreSQL row-level security is enabled for the runtime tables, and backend and auth access is scoped through the runtime roles plus `app.user_id` and `app.workspace_id` session settings.

## Decisions

- One monorepo keeps shared API contracts and the data model together, makes coordinated backend/mobile changes easier, and lowers operational overhead at this stage.
- Postgres is the primary backend database because flashcards data is relational (workspaces, cards, review events, sync metadata), transactions and consistency matter, and schema and query evolution for scheduling, stats, and filtering is simpler than with DynamoDB.
