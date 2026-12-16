# Android

Read the [release entry point](README.md) for authorization, completion, and
required reading, and the mandatory [shared evidence rules](evidence.md) before
following this procedure.

Apply [Reuse Existing Artifacts](evidence.md#reuse-existing-artifacts) and the
[Android Cloud Release Gate](evidence.md#android-cloud-release-gate) to this flow.

Keep Google Play managed publishing **OFF** by default so approved changes
publish automatically as soon as Google approves them. Fix product issues
discovered after publication in later updates. Existing release gates
still apply before submission/publication. Enable a manual publishing hold only
when the user explicitly requests it, and preserve any user-reserved final action
under the [release authorization rules](README.md).

Google Play tracks phone (`production`) and Wear OS (`wear:production`)
separately. Apply [scope selection](README.md#select-release-scope) to each track
and record the decision in the [ledger](evidence.md#release-ledger). Resume a
retained draft or submission at its first unfinished gate using its pinned
source, artifact and passing gates.
For an approved artifact, verify retained evidence and continue at step 8.
For a retained public artifact, verify step 9 using the shared historical
evidence rule.

For a selected Wear update that keeps the phone version, resume a retained Wear
draft and check public phone compatibility before submission. A fresh Wear draft requires a combined
dispatch, which uploads a new phone draft first. Before any combined dispatch,
verify that scope selection calls for both uploads. If the phone keeps its
existing version or submission, record the fresh Wear draft as blocked.

The physical Device Run sessions are mandatory for a new Android bundle.
Apply the [Wear pairing requirements](#wear-os-submission) to Wear submissions
and the [standing best-effort policy](README.md#standing-best-effort-release-policy)
to other unavailable testing.

1. Pin the intended release SHA and confirm its required
   `Repository static checks` passed. Use a checkout with no uncommitted source
   changes and apply the [cloud-first gate](evidence.md#android-cloud-release-gate).
   Use local parity commands only for diagnosis or uncovered OS-specific behavior; routine dispatch does not require duplicate local CI, Release builds or emulator smokes. Check whether the
   [API 30 walkthrough](#first-release-api-30-walkthrough) is applicable and
   retain or plan its evidence before publication.
2. Before dispatch, inspect Play Console's Publishing overview for all pending
   changes and active reviews. Use [Play rejection recovery](#play-rejection-recovery)
   to clear affected rejected releases before dispatch. The upload commits
   an app-wide edit. Other pending changes can enter review with a draft upload.
   Require managed publishing OFF unless the user requested a manual hold above,
   no active review and an empty ready-to-submit queue before upload. Preserve
   active reviews and resolve unrelated pending changes with the release owner
   before proceeding.
   The publisher uses `ERROR_IF_IN_REVIEW` in Google's
   [edit commit API](https://developers.google.com/android-publisher/api-ref/rest/v3/edits/commit)
   and fails if a review starts during the run. It omits `changesNotSentForReview`,
   which Google supports conditionally after rejection and can reject for apps
   whose changes enter review automatically. The API guard protects active reviews;
   it does not isolate other pending changes or guarantee a manual-review hold.
   Dispatch `Android Release` (`.github/workflows/android-release.yml`) with
   `Git SHA to release` (`target_sha`) set to the release commit and optionally
   supply the [localized phone notes JSON](release-notes.md#android-draft-upload-input).
   Set `include_wear_os=false` for a phone-only upload and select a SHA that
   supports phone-only builds. Enable `include_wear_os` when both uploads are
   intended. Record the target SHA, run/attempt, version codes and release
   identifiers from the summary.
3. Device Run runs the [named critical journeys and compatibility smoke](../android-ci-cd.md#choose-the-device-run-devices)
   sequentially on physical API 37 and API 30 devices. The signed AAB build and
   R8 gate run in parallel. The Play draft upload waits for hosted CI, the
   signed build and both passing sessions.
4. Verify the effective physical sessions, every job/execution and every
   selected named case using the [Device Run evidence](../android-ci-cd.md#device-run-results-and-release-correlation).
   Preserve any original failed attempt and inspect the reason and destination
   of its retry. Failed, missing or unexpectedly skipped required results
   block publication. Record the release candidate's
   [independent-client card and rating sync check](evidence.md#independent-client-sync-check).
5. Require green `Android Release` and signed AAB publisher provenance, or
   [recover an exact bundle](#exact-bundle-upload-recovery) after a phone publisher
   failure. If only the Wear OS upload failed after the phone draft committed,
   readiness for that phone draft remains blocked. A fresh combined dispatch
   assigns a new phone version code and replaces the phone draft first.
   Apply scope selection before replacing that draft. If the replacement phone
   upload is outside scope, preserve the draft and keep unfinished work pending.
   Rerunning failed jobs cannot recover the Wear bundle
   from the original attempt. Inspect build/lint and native diagnostics under the
   [warning policy](README.md#release-warning-policy), then retain the
   [readiness manifest and report](readiness.md#generate-the-android-manifest).
6. In Google Play Console, select each draft being advanced by its release
   name and version code from the run summary. For the phone, use
   `main-draft-<releaseIdentifier>`. For `wear:production`, use the Wear OS form
   factor. Verify each draft's SHA/run/attempt against the passing Device Run
   sessions. For the phone draft, confirm its uploaded AAB manifest advertises
   minimum API 30 and target API 37. Source declarations alone do not prove the
   distributed minimum. Device Run exercises the debug APKs from that SHA. The
   production artifact is the signed AAB from the same release run.
   Check Publishing overview again: verify the exact intended draft and saved
   publishing mode under the policy above, and that unrelated changes or reviews
   were not unexpectedly submitted, cancelled or replaced. App policy may send changes for review
   automatically; record the actual state rather than assuming a manual-review hold.
   Before publishing the first API-30-compatible release or a change affecting
   its OS-specific behavior, complete the applicable
   [API 30 walkthrough](#first-release-api-30-walkthrough) checks and retain their evidence.
   Reuse completed first-release evidence when that behavior is unchanged.
7. For a selected phone draft, compare its notes with the retained dispatch
   input or enter them in Console if the input was empty. For a selected Wear OS
   draft, enter its notes in Console. Verify saved translations against the
   [prepared notes](release-notes.md#android-draft-upload-input). Before advancing
   a Wear production draft, complete the [Wear OS submission checks](#wear-os-submission).
   After the applicable gates pass and any unavailable testing is recorded
   under the standing policy, use **Next** in each intended draft to preview
   and confirm it. In **Publishing overview**, verify the full app-wide change
   set and use **Send for review** if manual submission is required. Verify the
   intended changes under **Changes in review** or the actual later state, and
   complete any publication action already available.
8. Follow each intended production version code through Play review and
   publication. Verify managed publishing remains OFF and automatic publication
   follows approval.
   If the user explicitly requested a manual hold, approval leaves changes ready
   to publish: complete **Publish changes** when authorized, preserving any
   user-reserved final action. See Google's
   [review and managed publishing controls](https://support.google.com/googleplay/android-developer/answer/9859654?hl=en).
   Confirm the production rollout and intended countries/audience; record any
   staged percentage or hold rather than describing it as full rollout.
9. For each intended form factor, verify the exact target version code is
   public at its intended production rollout scope using Play release and
   public availability evidence. Record the public URL, version/code, rollout
   scope and verification time. Do not add an installation, extra test, or wider
   propagation wait when available evidence already establishes this publication.
   Use an eligible installation/update only if needed to resolve uncertain
   availability. If approved but unavailable at the selected scope, keep the
   channel open as propagation pending or blocked according to evidence.

Each selected track completes when its GitHub and physical Device Run gates
pass, applicable OS-specific acceptance or an unavailability decision is
recorded, and the exact production version is public at the intended scope.
Apply the [canonical completion contract](README.md#release-inventory-and-completion).

Configuration, Device Run access, artifact correlation, and Play translation
checks: [Android CI/CD](../android-ci-cd.md).

## Wear OS submission

Apply [release scope selection](README.md#select-release-scope) to the watch
separately. Require a Play-installed paired smoke only for material changes
to how the watch connects to or signs in through the phone, such as changes to
the Wearable Data Layer protocol, capability discovery, or the shared app ID
and signing identity. For other releases, record the source comparison in the
ledger. This includes routine changes to shared Review, storage, and backend
sync. Apply steps 1, 2, and 5 to every Wear submission.

1. Use phone production rollout and availability evidence to verify that a
   public phone build that answers the watch candidate's sign-in handoff
   covers the full Wear review audience. Record the compatible version code
   and coverage in the ledger. Keep Wear production pending if a staged or
   restricted rollout leaves any reviewer coverage uncertain or incomplete.
   If the same submission would replace that phone build, verify the new phone
   bundle also answers the pinned watch candidate's handoff before sending both.
   If a compatible phone release is needed, leave Wear production in draft
   and apply steps 6–9 to the phone alone. Drafts are separately editable by
   form factor. Confirm **Publishing overview** contains only the intended
   phone changes, then recheck any **Save for later** changes after submission.
   Verify reviewer coverage before resuming the pinned Wear draft.
2. In **App content → Sign in details**, use **Manage** or **Start declaration**
   to verify the Wear steps in **Any other instructions**. Describe installing
   the public phone companion, signing in to the official service with the
   dedicated review demo account, and opening Review on the paired watch.
   Confirm the reviewer can sign in from any location without an operator or
   inbox access. Keep credentials in the private Console instructions.
   [Google's setup](https://support.google.com/googleplay/android-developer/answer/9859455?hl=en) ·
   [Reviewer credential requirements](https://support.google.com/googleplay/android-developer/answer/15748846?hl=en)
3. When a paired smoke is required, roll out the pinned watch bundle on
   **Wear OS → Internal testing** (`wear:internal`). If Play requires review,
   verify the app-wide change set and send only the intended internal change
   and applicable access details.
   Install the watch and phone companion from Play. Verify the exact internal
   watch and public production phone version codes, the shared application ID,
   and the matching Play app-signing certificate. Match the installed phone
   version code to the public rollout verified above. Use a phone account
   outside testing if exact artifact and rollout evidence leave availability
   uncertain.
4. On those Play installs, use fresh app state and the documented demo sign-in.
   Ensure the demo queue has a due card before running the setup, first Review
   and rating-sync portions of the
   [Wear manual flow](../wear-os.md#try-it-in-the-emulator). Verify the watch links
   to the account, shows a due card and syncs a rating to the phone. Require
   this smoke to pass before submitting the Wear production draft.
   Device Run covers phones only. Use a second pairing to cover a changed
   device-specific path or diagnose a failure. In the ledger, record both
   models and OS versions, version codes and tracks, signing identity, time and
   outcome for each pairing. Handle unavailable additional coverage under the
   [standing policy](README.md#standing-best-effort-release-policy) and reuse
   evidence under the [shared artifact rules](evidence.md#reuse-existing-artifacts).
5. Before submission, including after any required smoke, confirm on the phone
   that the demo account's workspace and Review filter have due cards for the
   reviewer. If you replenish the demo queue, confirm that the phone syncs it.

## Play rejection recovery

1. Read the policy notice. Use the form-factor selector to check phone and
   Wear production and test tracks for flagged version codes and releases
   rejected in the same submission. If a track's latest release was rejected,
   open its summary and select **Discard release**. For a draft with a
   flagged code, use **Discard draft release**. [Play release controls](https://support.google.com/googleplay/android-developer/answer/9859348?hl=en)
2. Replace the flagged code where it is served with a corrected bundle that
   passes the required gates. For manual replacement, use **Manage track →
   Create new release** and verify the flagged previous bundle is under **Not
   included**. Follow Play's required rollout to deactivate it on each
   affected track. [Play policy resubmission](https://support.google.com/googleplay/android-developer/answer/2477981?hl=en)
3. Reopen **Publishing overview**. Discarding a release can leave other
   changes ready to send. Before **Send for review** in step 7, confirm the
   intended form factors, tracks, replacement codes and access changes.

## Intermittent Play translation failures

Play can report unsupported languages or failed translations despite enabled
languages. The [reported incident](https://support.google.com/googleplay/android-developer/thread/473681791?hl=en)
recovered with the unchanged AAB about 18 hours later; this is not a guaranteed
wait. Preserve all languages/settings and the exact bundle/hash. Wait, then make
one authorized retry through the applicable recovery route; stop if it fails
again. For a manual Console retry, reuse the draft and original signed AAB.
Reload after saving to distinguish an old failed-upload message from the
persisted candidate; verify its identity, translations and remaining gates.

Restore the pinned localized notes and resume at step 7, including the Wear
submission checks when applicable. Verify the saved publishing mode and follow
step 8 through quick checks, approval and publication under the policy above.
Apply step 9 to each intended form factor before calling Android complete.

## Exact-bundle upload recovery

Use `Android Release Upload Recovery`
([workflow](../../.github/workflows/android-release-upload-recovery.yml)) only
when the original release's CI, required Device Run sessions, signed build and R8
checks passed, the phone publisher failed, and the Wear OS publisher, if
present, was skipped. This includes a failed upload or, with a separate
signed-build job, a skipped upload following a failed publisher configuration,
checkout, artifact/notes download or Play authentication step. Resolve the
cause, merge any publisher code fix through green PR checks and retain the
failed run.
Source changes require the bounded comparisons and affected gates in
[artifact reuse](evidence.md#resume-and-artifact-reuse).

1. Retain the original full native reports, named inventory, diagnostics,
   signed AAB, signing verification and resolved failure. Record the original
   source SHA, run/attempt, version/code, signed bundle and native-summary artifact IDs,
   and independently verified AAB and summary SHA-256 values. For workflows with
   localized-notes support, also retain the separate original run/attempt notes
   artifact and its preflight SHA-256, including an explicitly empty input.
2. Immediately before dispatch, verify managed publishing OFF unless the user
   requested a manual hold above, no active review and an empty ready-to-submit
   queue. Resolve unrelated pending changes first.
   Play's **Save for later** is a temporary exclusion: saved changes can return
   after another review starts. Inspect them again after upload and before
   publication; see Google's [publishing controls](https://support.google.com/googleplay/android-developer/answer/9859654?hl=en).
3. Supply the pinned identities and hashes to the recovery workflow and confirm
   the preflight only after all retained gates are reviewed. It downloads exact
   artifact IDs, verifies GitHub ZIP digests, original successful gates and
   the named selections at the original source SHA. Historical four-device
   runs retain all four required selections. It discovers the original
   attempt notes artifact by
   exact name/ID and creation time, verifies its ZIP digest, logged manifest hash
   and source/version/run/attempt binding, and supplies identical notes to the
   publisher. Missing or mismatched notes evidence blocks recovery. No new notes
   can be supplied; legacy workflows without notes support remain recoverable.
   It builds nothing and preserves the original code/name.
   Play must return the same bundle code and SHA-256, whether already present
   or uploaded from those original bytes. A mismatch or failed API call stops
   recovery; never remint a code, choose a newer artifact or retry blindly.
4. Require the recovery workflow to succeed and its publisher provenance to
   show a committed single production draft for the pinned code. Retain both
   workflow identities: original failed release/build/native attempt and separate
   successful upload recovery. Keep the original release identity on the
   [readiness gates](readiness.md), with compound evidence references covering
   the original passing gates and recovered publisher. Do not change the
   original workflow conclusion or relabel its native sessions.
5. Resume step 6 above with the exact recovered bundle. Recheck app-wide Play
   state, delivered translations, processing and publication controls; upload
   recovery alone does not establish readiness or public availability.
   Recovery re-uploads only the phone bundle. Complete that track after steps
   6–9. For selected Wear work, resume a verified draft or follow the fresh
   upload rule above.

## First-release API 30 walkthrough

Complete this walkthrough for the first API-30-compatible release. For later
releases, repeat steps 1–3 together whenever an OS-specific behavior change
affects any of them. Repeat step 4 or 5 only if the change affects that step.
Reuse the completed first-release evidence, recording its source/build/device,
results and why the current changes leave the exercised behavior applicable.
Use the shared source-comparison rules when the artifact source differs.

When applicable, use an Android 11 / API 30 device with the release candidate
for the same SHA, record the build identity and device, and retain
screenshots/logs for failures.

1. Start the [independent-client sync check](evidence.md#independent-client-sync-check)
   and record its baseline before going offline. Create and rate the check card
   offline and verify it in Cards.
2. Close and relaunch the app while still offline. Confirm the card and review
   state remain intact and the local workspace still opens.
3. Reconnect and complete the sync check with the same card and rating.
4. Attach an image using the existing system media picker, return to the editor,
   save, and verify the attachment opens. Confirm there is no broad storage
   permission requirement.
5. Open reminder settings and verify native notification enablement is shown
   without a POST_NOTIFICATIONS runtime request. Disable/re-enable app
   notifications in Android notification settings, return to the app and
   verify the displayed status refreshes. Enable a study reminder, background
   the app, and verify a delivered reminder opens Review. Keep the configured
   reminder time and background delivery evidence; WorkManager delivery follows
   Android battery/background scheduling.

Fix observed app/test failures and recheck; handle unavailable walkthrough coverage under the [standing policy](README.md#standing-best-effort-release-policy).
