# FSRS Scheduling Logic

The backend, the iOS app, and the Android app schedule cards with full FSRS-6, mirroring the official [`ts-fsrs` 5.2.3](https://github.com/open-spaced-repetition/ts-fsrs) scheduler flow with the official default weights ([algorithm notes](https://github.com/open-spaced-repetition/fsrs4anki/wiki/The-Algorithm)). This document holds the cross-client contract and the product boundaries around that algorithm; the transitions, math, and fuzz are the code.

## Mirror contract

- There are exactly three independent copies of the scheduler, and they must stay behaviorally identical: [backend](../apps/backend/src/scheduling/index.ts), [iOS](../apps/ios/Flashcards/Flashcards/Review/Scheduling/FsrsScheduler.swift), and [Android](../apps/android/data/local/src/main/java/com/flashcardsopensourceapp/data/local/model/scheduling/FsrsScheduler.kt). Shared symbols carry `Keep in sync with` comments naming their counterparts.
- Scheduler-settings validation and defaults are a second three-way mirror: backend [`workspaceSettings.ts`](../apps/backend/src/scheduling/workspaceSettings.ts) and [`workspaceConfig.ts`](../apps/backend/src/scheduling/workspaceConfig.ts), iOS [`WorkspaceSettingsStore.swift`](../apps/ios/Flashcards/Flashcards/Database/Workspace/WorkspaceSettingsStore.swift) and [`SchedulerSettingsSupport.swift`](../apps/ios/Flashcards/Flashcards/Review/Scheduling/SchedulerSettingsSupport.swift), and Android [`WorkspaceSchedulerSettingsSupport.kt`](../apps/android/data/local/src/main/java/com/flashcardsopensourceapp/data/local/model/scheduling/WorkspaceSchedulerSettingsSupport.kt). A settings change updates all three in the same PR; the Android file carries no `Keep in sync with` comments, so this list is its only pointer.
- The web app has no scheduler of its own: its local review submission and review-button previews import the backend module, and [`types/study.ts`](../apps/web/src/types/study.ts) mirrors the data contract.
- Fuzz is deterministic, seeded from the review itself, so every platform produces the same interval for the same review.
- Parity is enforced by the shared golden vectors in [`tests/fsrs-full-vectors.json`](../tests/fsrs-full-vectors.json), consumed by the [backend](../apps/backend/src/scheduling/index.test.ts), [iOS](../apps/ios/Flashcards/FlashcardsTests/Review/FSRS/FsrsSchedulerParityTests.swift), and [Android](../apps/android/data/local/src/test/java/com/flashcardsopensourceapp/data/local/model/FsrsSchedulerParityTest.kt) parity tests. The suite is intentionally targeted at the core cross-platform contract rather than every scheduler-adjacent detail.
- A scheduler change updates all three copies, the vectors, and all three test suites in the same PR.

## Product boundaries

- FSRS weights are pinned in code and are not user-configurable.
- Scheduler settings live on the workspace row, not per card ([backend](../apps/backend/src/scheduling/workspaceSettings.ts), [defaults](../apps/backend/src/scheduling/workspaceConfig.ts)). They are forward-only: a change affects future reviews only, and existing card rows remain authoritative.
- Each transition uses the review timestamp the client supplied (`reviewedAtClient`), not server processing time.
- The card row's scheduler state and the workspace row's settings are the runtime source of truth. Append-only `review_events` are history, not a guaranteed rebuild source across settings edits; replaying them is allowed only in tests, explicit development utilities, and controlled migrations.
- Normal reads are pure reads: they never repair missing or invalid scheduler state and never fall back to replayed history. Review submission fails on impossible persisted state, writes must preserve the card invariants the scheduler validates, and existing invalid state is repaired only by a migration or explicit maintenance that never rewrites or deletes `review_events`.
- Labels such as `new`, `due`, `scheduled`, and `reviewed` are derived product views, not a replacement for persisted scheduler state.

## Anki chat import

When an attached package has study progress, chat offers to keep the schedule or start fresh. Both choices preserve suspension. The [import authorization](../apps/backend/src/chatSandbox/ankiImport/authorization.ts) binds the next user reply to the inspected attachment. The first saved batch fixes the mode for that collection in the chat. Repeating an import leaves previously created cards intact. The [sandbox reader](../apps/backend/src/chatSandbox/ankiImport/collection.ts) reads due times and study data, and the [import writer](../apps/backend/src/chatSandbox/ankiImport/route.ts) creates the cards and publishes them through normal sync.

Anki stores review and cross-day learning due dates as collection-relative days. Day-based imports use the collection's recorded offsets and rollover. When a deck export omits the source preferences, the stored creation offset and Anki's default rollover define the imported due time. The package does not retain the source device's time zone or its daylight-saving rules. Intraday learning times use the stored timestamp directly.

Keeping progress seeds the card's scheduler state from Anki FSRS memory or real Anki grades. Imported grades never enter Nibomo review history, streaks, or the leaderboard. Unusable scheduling is reported before a batch writes.

## Review queue presentation

Review queue ordering is a cross-client presentation policy, implemented by the [backend](../apps/backend/src/agent/reviews.ts), [web](../apps/web/src/localDb/reviews/reviews.ts), [iOS](../apps/ios/Flashcards/Flashcards/Database/CardStore/CardStore+ReadSQL.swift), and [Android](../apps/android/data/local/src/main/java/com/flashcardsopensourceapp/data/local/database/review/ReviewCardSelectionDao.kt).
It chooses the next active card shown to the user; it does not change FSRS transitions, interval calculations, due counts, sync payloads, API contracts, database schema, remote config, workspace scheduler settings, or persisted scheduler state.

At queue evaluation time `now`, active queue entries are presented in this order:

1. recently reviewed due cards, where `dueAt <= now` and `fsrsLastReviewedAt` is in the inclusive range `[now - 1 hour, now]`
2. other due cards, where `dueAt <= now`
3. new cards, where `dueAt` is `null`

Cards with `dueAt > now` and cards with malformed `dueAt` values are not active queue entries, though preview or timeline surfaces may show them where supported; that includes recently reviewed cards that are still future-due.

Inside the two due buckets the order is `dueAt ASC`, then `createdAt ASC`, then `cardId ASC`; new cards follow `createdAt ASC`, then `cardId ASC`.

Cards that become due after `Again` or another short-step review can therefore rise ahead of a large old-overdue tail on the next normal queue refresh or review action.

### Review counts

Review counts include new cards and cards due now or overdue in the selected workspace, using the queue eligibility above. Deleted and suspended cards are excluded from review. Suspending a card preserves its FSRS state and due date. On web, iOS/iPadOS, Mac Catalyst, and Android:

- When Review is inactive, its navigation badge shows the count for the whole workspace.
- When Review is active, the filter control shows the count for the applied filter and the navigation badge is hidden. On Apple platforms, use a native toolbar badge where available and an inline count beside the filter elsewhere.

Show the exact count and hide it at zero. Counts update under the [non-blocking review](#non-blocking-review) rules.

### Non-blocking review

Review never blinks or blocks on any client:

- The card on screen stays until the user rates it, even if the canonical queue order changes in the background. No background refresh, rebuild, or sync swaps it or the prepared next card for another card; edits to either card update it in place. Exceptions: a filter change or workspace switch starts a new session in the new scope, including the fallback to all cards when the selected deck no longer exists (a tag selection that comes to cover every tag is the same scope, not a change), a [widget tap](home-screen-widgets.md#tap) can start a new session, and a card that leaves review (deleted locally or through sync, out of the filter, or no longer due because it was reviewed on another device) is replaced: a shown card advances to the prepared next card, and a prepared next card is re-prepared.
- The card a rating shows next is already prepared: text, answer buttons, and images (the next card's front and back, plus the current card's back); when no card remains, the empty state shows at once. If an image is still downloading, the card appears at once with an in-place placeholder sized from the local file when it is on disk, otherwise 4:3.
- A rating's reaction animation never delays the next card: it is fully prepared before the tap, starts only after the next card is on screen, and any touch or shortcut hides it at once.
- A rating saves one card and one review event and updates in memory only that card, the queue, workspace and filtered due counts, total counts, today's review count, and the streak badge. It never reads the whole workspace.
- Refresh the affected counts without scanning the full queue whenever the app returns to the foreground or the timer for the next due card fires. Refresh the bounded queue window when needed. Timing is approximate: "Again in 1 minute" may show a little later.
- A full rebuild runs only for a named reason: initial load, filter change, workspace switch, local card create/edit/delete/import, a sync that applied remote changes, return after 30+ minutes away or a date change, and a safety rebuild every 10 minutes while the app is open. It runs in the background, and the first rule above still holds.
- Screens that are not visible (decks, tags, card list, Progress charts, leaderboard) refresh when shown or a few seconds after the last rating, not on every rating.

## Dedicated agent review adapter

The [conversational review contract](conversational-reviews.md) exposes the existing
scheduler through the MCP and in-app chat `submit_review` tools and HTTP
`POST /v1/agent/reviews/submit`, and selects its next card with the queue order above.
It maps exact `Again`/`Hard`/`Good`/`Easy` strings to 0–3, stamps the review instant
on the server because the surface is online only, and returns the due time, interval,
state, reps, and lapses. It does not change the scheduler algorithm or released
first-party sync contracts.
