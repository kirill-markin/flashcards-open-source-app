# Managed Media Cross-Client Smoke

Use this manual smoke when a release changes managed image authoring, upload,
download, rendering, or workspace sync behavior. Keep the scope to image-only
managed media; audio and video are outside this checklist.

## Setup

- Use one production-like account and one shared workspace on Web, iOS, and
  Android.
- Use a small PNG or JPEG that is visually easy to recognize on every client.
- Start each destination client online, signed in, and able to sync the shared
  workspace.

## Checklist

For each path, create a new card on the source client with ordinary front/back
text and one image attachment that renders as a managed `fcasset:` reference.

| Source | Destination checks |
| --- | --- |
| Web | Sync iOS and Android, open the card, and confirm both render the image. |
| iOS | Sync Web and Android, open the card, and confirm both render the image. |
| Android | Sync Web and iOS, open the card, and confirm both render the image. |

Expected behavior for every path:

- The source client may save the card text locally before the image upload
  finishes.
- The source client eventually uploads the image through the managed media
  upload queue and completes the S3-backed media asset.
- Destination clients receive the card and logical media asset through sync,
  download the image bytes through the managed media download path, and render
  the image after sync/download completes.
- Destination clients must not remain permanently stuck on unavailable media
  after the source upload has completed and sync has run.

## iOS Card Photo Picker Regression

Run this flow on a real iPhone:

1. Open Cards, tap Add card, and open Front.
2. Enter ordinary text, tap Add image, and select a recognizable photo.
3. Confirm the Front editor remains visible after the system photo picker closes,
   the original text remains present, and the selected image appears in the
   preview strip.
4. Use Back to return to the card form; this must not save or dismiss the card.
   Open Back, enter ordinary answer text, return to the card form, and tap Save.
5. Confirm the new card is visible in Cards, reopen it, open Front, and confirm
   the text and image are still present.

Repeat the picker portion with each of these conditions:

- Tap Cancel in the system photo picker. The Front editor and enclosing card
  editor must remain open and unchanged.
- Select an animated GIF. The actionable rejection alert must appear, and
  closing it must leave the Front editor and enclosing card editor open with
  the existing text unchanged.
- Select JPEG- and HEIC-origin photos, including once while the iPhone is
  offline. Each supported photo must be inserted locally while the Front editor
  and enclosing card editor remain open; upload may wait for connectivity.

## Failure Evidence

If any path fails, capture:

- source client and version/build
- destination client and version/build
- media asset id from the `fcasset:` reference
- card id, if visible in diagnostics or logs
- approximate timestamp and timezone
- whether the source client still shows a pending or failed upload state

## Generated Image Chat Tool

After a release that changes the generated-image tool is deployed, make the next permitted real image request from a signed-in production chat:

- Explicitly request one teaching-relevant image and confirm the assistant
  inspects the card first and names the card and side.
- While background promotion is outstanding, inspect the requested side and
  confirm it contains exactly one pending marker:
  `![<alt>](fcasset:<mediaAssetId>?state=pending)`. Ordinary card text on both
  sides must remain unchanged.
- After promotion completes, sync Web, iOS, and Android. Confirm the same
  marker becomes `![<alt>](fcasset:<mediaAssetId>)`, the image renders
  everywhere, and no answer-revealing content appears on the front.
- Confirm the pending and ready writes each appear as card hot-sync changes
  with the generated operation metadata. The media asset registration and
  query-free card marker must become durable in the same promotion
  transaction.
- Do not make additional real image requests for ceiling, retry, replay,
  cancellation, claim-loss, guest, or terminal-failure checks. Use the
  deployed automated Postgres integration result and structured promotion-job
  logs to confirm that retries retain `?state=pending`, terminal failures
  change a still-present marker to `?state=failed`, access revocation performs
  the same transition, and guest chat stays SQL-only.
- For failure evidence without another paid image request, use the automated
  fixture's deterministic staged bytes and correlate the promotion `jobId`,
  `workspaceId`, terminal `errorCode`, and outcome in structured logs. Confirm
  the corresponding card hot-change record and failed marker; do not inject a
  production failure or replay a provider request.
- Record only model/status/request ID/duration and card/media IDs, never prompts, alt text, image bytes/base64, signed URLs, storage keys, or tool output.

### Generation ceilings

Three independent ceilings apply to one generated-image request: attempts per
run, checked first; per workspace sync replica per UTC day; and per workspace per
UTC calendar month. A generation paid with the person's own OpenAI key replaces
both windows with one own-key monthly ceiling per workspace. The numbers, their
order and what they count are in
[`generationBudget.ts`](../apps/backend/src/chat/cardImages/generationBudget.ts)
and [`generatedImageAttemptRepository.ts`](../apps/backend/src/chat/runs/generatedImageAttemptRepository.ts).

A card that was deleted between the model reading it and the request reaching
the backend comes back as the `card_not_found` tool result instead of failing
the turn; the identical 404 raised after the provider was paid still fails the
run. See [agent tool surfaces](agent-tool-surfaces.md#error-codes-a-caller-can-receive).

## MCP card images

Status: draft. Run this section only after the MCP image tools ship; their
exact names, inputs, and job-status shape are follow-up, so a step below names
a capability ("generate", "upload", "attach", "batch", "status", "retry",
"cancel", "remove"), not a tool. Prompt and alt-text rules live in
[MCP card images](mcp-card-images.md).

Every report labels each result **simulated** or **live**:

- **Simulated**: local backend from `make local-app` with its Docker Postgres,
  synthetic data, and a deterministic fixture image source. No provider calls,
  no production data, no cost. Proves job, attachment, and integrity behavior,
  not provider quality or store builds.
- **Live**: the deployed MCP endpoint, a real MCP client, and signed-in Web,
  iOS, macOS (Mac Catalyst), and Android builds. Counts against the
  [generation ceilings](#generation-ceilings); make only the requests listed.

A test that was not run is reported as not run, never as passed.

### Simulated: synthetic backend at book scale

1. Seed one synthetic workspace with 1,000 cards with generated UUIDs and
   synthetic text, half with an existing managed image on the back and some
   with LaTeX, code blocks, tags, and review history. Record a checksum of each
   card's text, tags, and scheduling fields before the run.
2. Submit one dry-run batch over all 1,000 IDs with "only missing images".
   Expect a plan covering only cards without images and no writes.
3. Submit the real batch. Expect one job ID returned immediately, not one call
   per card.
4. While it runs: edit the text of a few target cards, stop and restart the
   worker, and drop the MCP client connection. Then poll status.
5. Cancel, then resume or retry. Expect completed cards untouched, only failed
   or pending ones retried, and no duplicate image on any card.
6. Resubmit with the same idempotency key. Expect the existing job, not a new
   one.
7. Verify on completion:
   - completed + failed + skipped + cancelled equals requested;
   - every completed card has exactly one new ready `fcasset:` reference on the
     requested side, appended after existing content;
   - edited cards keep the edit (no stale text restored);
   - checksums of everything except the appended reference are unchanged;
   - no card outside the selection, and no card in another workspace, changed;
   - a request against a card ID from another account is refused.

### Live: one card across all clients

Use one production account, one test workspace, and one live MCP client.

1. Create a test card with a question on the front and the answer on the back.
2. From the MCP client, generate one back-side image with the
   [chain-linking template](mcp-card-images.md#3-chain-linking-storyboard).
   Confirm the client gets a job or image ID and status, and that the card shows
   one pending marker while the job runs.
3. Separately render a simple labeled diagram locally to an accepted raster
   format, upload it with `upload_media`, and attach the resulting media asset to
   the same back side.
4. Sync Web, iOS, macOS, and Android. On each, confirm both images render on
   the back, the gallery layout follows
   [image galleries](review-markdown-rendering.md#image-galleries), alt text is
   exposed to VoiceOver/TalkBack/screen readers, the front shows no image, and
   card text and review state are unchanged.
5. Remove the uploaded image through MCP. Confirm the generated image and all
   text remain on every client after sync.
6. Confirm a front-side request that would reveal the answer is declined or
   corrected by the assistant (judged by a person; record the transcript
   outcome, not the prompt).

Record evidence as in [Failure Evidence](#failure-evidence), plus job ID and
the MCP client name and version. Never record prompts, alt text, image bytes,
signed URLs, or storage keys from live runs.
