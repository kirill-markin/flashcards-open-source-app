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
- Each transition uses the review instant (`clientUpdatedAt` on a study action, `reviewedAtClient` on the event). Sync delay does not change it.
- The card row's scheduler state and the workspace row's settings are the runtime source of truth. Append-only `review_events` are history, not a guaranteed rebuild source across settings edits; replaying them is allowed only in tests, explicit development utilities, and controlled migrations.
- Normal reads are pure reads: they never repair missing or invalid scheduler state and never fall back to replayed history. Review submission fails on impossible persisted state, writes must preserve the card invariants the scheduler validates, and existing invalid state is repaired only by a migration or explicit maintenance that never rewrites or deletes `review_events`.
- Labels such as `new`, `due`, `scheduled`, and `reviewed` are derived product views, not a replacement for persisted scheduler state.

## Anki chat import

When an attached package has study progress, chat offers to keep the schedule or start fresh. Both choices preserve suspension. The [import authorization](../apps/backend/src/chatSandbox/ankiImport/authorization.ts) binds the next user reply to the inspected attachment. The first saved batch fixes the mode for that collection in the chat. Repeating an import leaves previously created cards intact. The [sandbox reader](../apps/backend/src/chatSandbox/ankiImport/collection.ts) reads due times and study data, and the [import writer](../apps/backend/src/chatSandbox/ankiImport/route.ts) creates the cards and publishes them through normal sync.

Anki stores review and cross-day learning due dates as collection-relative days. Day-based imports use the collection's recorded offsets and rollover. When a deck export omits the source preferences, the stored creation offset and Anki's default rollover define the imported due time. The package does not retain the source device's time zone or its daylight-saving rules. Intraday learning times use the stored timestamp directly.

Keeping progress seeds the card's scheduler state from Anki FSRS memory or real Anki grades. Imported grades never enter Nibomo review history, streaks, or the leaderboard. Unusable scheduling is reported before a batch writes.

## Review queue presentation

On web, iOS/iPadOS, Mac Catalyst and Android, open **…** in Review to choose **Review** or **Practice**, even when nothing is due. Both use the same filter. The selection is a draft until **×** closes the panel. A mode change starts on the question. Switching back before closing keeps the original card and side.

**Queue** previews the selected mode, starting with the current and prepared cards when eligible. Activate any row to open its card editor. Save or cancel returns to Queue, and saved edits update eligible rows. Opening Queue, the card editor or either timing editor leaves the study session intact.

In both modes, follow platform conventions and mirror the controls for right-to-left layouts.

- **Question** — Above **Show answer**, place **Undo** at the leading edge when available and **Later** at the trailing edge when enabled. Later advances without a rating, streak credit or points.
- **Answer** — Place **Back** above **Again**, **Hard**, **Good** and **Easy**. Back only hides the answer.
- **Empty queue** — Show **Undo** alone at the bottom leading edge when available.

### Undo

On [updated clients](architecture.md#study-actions-and-undo-v1), all four ratings and Later in Review and Practice share one personal stack per workspace. It spans filters, sessions, restarts and synced devices. Undo targets the latest eligible action among the last 20. Each action expires 24 hours after the tap. Cancelled, invalidated and expired actions still occupy their slots, so Undo cannot bring back a 21st action.

On local success, immediately show the card front in its original mode and filter, even from an empty queue or after a tag edit. Use current content and keep the answer hidden. Report an unavailable filter explicitly. Undo leaves edits, deletions, settings, media and unrelated actions alone.

- **Review** restores the learner's previous hold if still live, otherwise clears it. Undoing a Review rating also restores all nine FSRS fields exactly as saved before the tap. Review Later leaves FSRS unchanged.
- **Practice** restores the card's previous timer and turn in the same live session. For an action from another session or device, keep other cards' timers only if Undo leaves the active [Practice scope](#practice) unchanged. Practice Later [syncs](architecture.md#push) even though its timer stays local.

Offline changes and counts can be provisional. The server rechecks the exact action ID at sync. If the target expires, changes or conflicts with newer progress, [reconcile the rejected action and its dependents](architecture.md#push) and show the reason. Never undo a substitute or overwrite newer progress.

### Scheduled Review

Review ratings update FSRS. Later puts a personal hold on the card across all matching decks and tags in the workspace. It leaves the schedule and other learners' queues unchanged. The hold starts at the tap, including offline. Another updated device honors it once received through [sync](architecture.md#private-review-data).

Exclude a held card while `deferredUntil > now`. At equality the usual rules apply. The card becomes available at the later of its due time and the hold deadline, or at the deadline alone for a new card. A grade that changes the schedule, suspension, deletion or a progress reset covering the card invalidates the hold, even on a new card. Text and tag edits preserve it.

Review queue ordering is a cross-client presentation policy, implemented by the [backend](../apps/backend/src/agent/reviews.ts), [web](../apps/web/src/localDb/reviews/reviews.ts), [iOS](../apps/ios/Flashcards/Flashcards/Database/CardStore/CardStore+ReadSQL.swift), and [Android](../apps/android/data/local/src/main/java/com/flashcardsopensourceapp/data/local/database/review/ReviewCardSelectionDao.kt).

At queue evaluation time `now`, the first matching group takes priority.

1. recently reviewed due cards, where `dueAt <= now` and `fsrsLastReviewedAt` is in the inclusive range `[now - 1 hour, now]`
2. other due cards, where `dueAt <= now`
3. new cards, where `dueAt` is `null`

Cards with `dueAt > now` and cards with malformed `dueAt` values are not active queue entries, though preview or timeline surfaces may show them where supported; that includes recently reviewed cards that are still future-due.

Inside the two due buckets the order is `dueAt ASC`, then `createdAt ASC`, then `cardId ASC`; new cards follow `createdAt ASC`, then `cardId ASC`.

Cards that become due after `Again` or another short-step review can therefore rise ahead of a large old-overdue tail on the next normal queue refresh or review action.

### Practice

Practice repeats every active card in the selection, including future cards and cards held in Review. Ratings and Later set a return time for this session only. They leave FSRS and Review holds intact. Changing mode, changing the effective scope or ending the session discards the timers. Choosing a mode on one device does not switch another device.

After the current and prepared cards, take repeats whose timers have elapsed, then cards unseen in this session in creation order with card ID breaking ties. If all remaining cards are waiting, show the earliest one immediately. Order repeats by return time, then turn, then card ID. Even a single card repeats after any rating or Later, always with the answer hidden.

Progress and rankings use [uncancelled answers](architecture.md#effective-history-and-transfers). Progress shows private Practice totals for all time and the selected period. Repeating a card adds answers but counts that card once per period. Any rating in either mode, including Again, contributes to one personal streak day per local date across workspaces. Practice can extend the streak used for the daily **Streak** ranking and earns zero **Reviews** points. Only eligible Hard, Good and Easy ratings in Review count toward Reviews.

### Review counts

Due counts use [scheduled Review](#scheduled-review) even in Practice. Count each available new or due card once. Holds leave total card counts and raw FSRS forecasts unchanged. Both modes exclude deleted and suspended cards. Suspending a card preserves its FSRS state and due date.

- When the Review screen is inactive, its navigation badge shows the count for the whole workspace.
- On the Review screen, hide the navigation badge and show the filtered due count on the filter control. On Apple platforms, use a native toolbar badge where available and an inline count beside the filter elsewhere.

Show the exact count and hide it at zero. Counts update under the [non-blocking review](#non-blocking-review) rules.

Widget questions, review reminders and agent queue reads use scheduled Review. Apple Watch and Wear OS always run scheduled Review, regardless of the phone's mode. They honor received holds and offer only Show answer and the four ratings.

### Non-blocking review

Both modes keep the current and next presentations stable while eligible.

- A rating or Later advances the card. Background reordering leaves both cards in place and edits update them in place. If either loses eligibility, including through a synced hold in Review, replace it. Promote the prepared card when the shown card leaves.
- A filter or workspace change starts a new session, including fallback to all cards when the selected deck disappears. A tag selection that comes to cover every tag remains the same scope. A [widget tap](home-screen-widgets.md#tap) can start a new Review session.
- Prepare the next card's text, answer buttons and images on both sides, plus the current card's back, before the tap. Show the empty state only once the queue is exhausted. If an image is still downloading, the card appears at once with an in-place placeholder sized from the local file when it is on disk, otherwise 4:3.
- A rating's reaction animation never delays the next card: it is fully prepared before the tap, starts only after the next card is on screen, and any touch or shortcut hides it at once.
- Save each rating, Later or Undo locally with its outbox operation. Update the affected card, queue, counts and streak badge without scanning the workspace or waiting for sync. After Undo, prepare the next eligible card behind the restored front.
- Refresh the affected counts when the app returns to the foreground, a card becomes due or a hold expires. Refresh the bounded queue window when needed. On the web, the background count refresh scans all workspace cards in batches outside the rating path. A timer may fire a little late.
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
