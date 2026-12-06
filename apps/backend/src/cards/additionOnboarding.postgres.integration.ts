import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { strToU8, zipSync } from "fflate";
import pg from "pg";
import sharp from "sharp";
import { ensureUserProfile } from "../auth/ensureUser";
import { createBackendObservationScope } from "../observability/sentry";
import { updateAccountPreferences } from "../routes/system/account/accountPreferences";
import { parseAccountPreferencesInput } from "../routes/system/support";
import { HttpError } from "../shared/errors";
import { parseSyncBootstrapInput, parseSyncPushInput } from "../sync/contracts/input";
import { ensureWorkspaceReplica } from "../sync/identity/replica";
import { processSyncBootstrap } from "../sync/replication/bootstrap";
import { processSyncPush } from "../sync/replication/push";
import {
  confirmWorkspacePackageImport,
  type WorkspacePackageImportConfirmInput,
} from "../workspacePackages/import/apply/importConfirm";
import { createWorkspaceForUser } from "../workspaces";
import { createCards, deleteCard } from "./mutations";
import type { Card, CardSnapshotInput } from "./types";

const now = "2026-11-25T10:00:00.000Z";

async function createAccount(): Promise<Readonly<{ userId: string; workspaceId: string }>> {
  const account = await ensureUserProfile(randomUUID(), null);
  assert.ok(account.selectedWorkspaceId);
  assert.equal(account.preferences.firstCardAdditionOnboardingCompleted, false);
  return { userId: account.userId, workspaceId: account.selectedWorkspaceId };
}

async function completed(userId: string): Promise<boolean> {
  return (await ensureUserProfile(userId, null)).preferences.firstCardAdditionOnboardingCompleted;
}

async function resetOnboarding(userId: string): Promise<void> {
  await updateAccountPreferences(userId, parseAccountPreferencesInput({ firstCardAdditionOnboardingCompleted: false }));
}

function createCardSnapshot(): CardSnapshotInput {
  return {
    cardId: randomUUID(),
    frontText: "Prompt",
    backText: "Answer",
    metadata: { version: 1, source: null, creationKind: "user_added" },
    tags: [],
    createdAt: now,
    deletedAt: null,
    dueAt: null,
    reps: 0,
    lapses: 0,
    fsrsCardState: "new",
    fsrsStepIndex: null,
    fsrsStability: null,
    fsrsDifficulty: null,
    fsrsLastReviewedAt: null,
    fsrsScheduledDays: null,
  };
}

function operation(payload: CardSnapshotInput) {
  return { operationId: randomUUID(), entityType: "card", action: "upsert", entityId: payload.cardId, payload, clientUpdatedAt: now };
}

test("only committed user additions advance the authenticated actor's card guide", async () => {
  const actor = await createAccount();
  const owner = await createAccount();
  const ownerPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL });
  try {
    await ownerPool.query(
      "INSERT INTO org.workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'member')",
      [owner.workspaceId, actor.userId],
    );
    await updateAccountPreferences(actor.userId, parseAccountPreferencesInput({ productAnalyticsEnabled: false }));
    const installationId = randomUUID();
    const push = (operations: ReadonlyArray<ReturnType<typeof operation>>) => processSyncPush(
      owner.workspaceId, actor.userId, parseSyncPushInput({ installationId, platform: "ios", operations }),
    );
    const legacy = { ...createCardSnapshot(), metadata: { version: 1, source: null } } as const;
    const demo = {
      ...createCardSnapshot(),
      metadata: {
        ...legacy.metadata,
        onboardingDemo: { version: 1, frontText: "Prompt", backText: "Answer", tags: [], cardType: "basic" },
      },
    } as const;
    await push([operation(demo), operation(legacy), operation({ ...createCardSnapshot(), deletedAt: now })]);
    assert.equal(await completed(actor.userId), false);

    const card = createCardSnapshot();
    const addition = operation(card);
    await assert.rejects(push([addition, operation({ ...createCardSnapshot(), frontText: " " })]), /frontText must not be empty/);
    assert.equal(await completed(actor.userId), false);

    const write = await push([addition]);
    assert.equal(write.operations[0]?.status, "applied");
    assert.equal(await completed(actor.userId), true);
    assert.equal(await completed(owner.userId), false);
    assert.equal((await ensureUserProfile(actor.userId, null)).preferences.firstReviewOnboardingCompleted, false);

    await resetOnboarding(actor.userId);
    assert.equal((await push([addition])).operations[0]?.status, "duplicate");
    const edit = { ...operation({ ...card, frontText: "Edited" }), clientUpdatedAt: "2026-11-25T10:01:00.000Z" };
    assert.equal((await push([edit])).operations[0]?.status, "applied");
    assert.equal(await completed(actor.userId), false);
  } finally {
    await ownerPool.end();
  }
});

test("bootstrap card guide completion requires pending creation intent", async () => {
  const { userId, workspaceId } = await createAccount();
  const installationId = randomUUID();
  const pushBootstrap = (targetWorkspaceId: string, pendingUserAddition: boolean) => {
    const card = createCardSnapshot();
    return processSyncBootstrap(targetWorkspaceId, userId, parseSyncBootstrapInput({
      mode: "push", installationId, platform: "ios",
      entries: [{
        entityType: "card", entityId: card.cardId, action: "upsert",
        ...(pendingUserAddition ? { pendingUserAddition: true } : {}),
        payload: { ...card, clientUpdatedAt: now, updatedAt: now, lastOperationId: randomUUID() },
      }],
    }));
  };

  await pushBootstrap(workspaceId, false);
  assert.equal(await completed(userId), false);
  const emptyWorkspace = await createWorkspaceForUser(userId, "Offline cards");
  await pushBootstrap(emptyWorkspace.workspaceId, true);
  assert.equal(await completed(userId), true);
});

test("a reset fences offline additions by save time on push and bootstrap", async () => {
  const { userId, workspaceId } = await createAccount();
  const bootstrapWorkspace = await createWorkspaceForUser(userId, "Delayed bootstrap");
  const installationId = randomUUID();
  const push = (card: CardSnapshotInput, uploadedAt: string) => processSyncPush(
    workspaceId, userId, parseSyncPushInput({
      installationId, platform: "ios", operations: [{ ...operation(card), clientUpdatedAt: uploadedAt }],
    }),
  );
  const bootstrap = (targetWorkspaceId: string, card: CardSnapshotInput, uploadedAt: string) => processSyncBootstrap(
    targetWorkspaceId, userId, parseSyncBootstrapInput({
      mode: "push", installationId, platform: "ios",
      entries: [{
        entityType: "card", entityId: card.cardId, action: "upsert", pendingUserAddition: true,
        payload: { ...card, clientUpdatedAt: uploadedAt, updatedAt: uploadedAt, lastOperationId: randomUUID() },
      }],
    }),
  );

  const beforeReset = new Date(Date.now() - 1_000).toISOString();
  const delayedPush = { ...createCardSnapshot(), createdAt: beforeReset };
  const delayedBootstrap = { ...createCardSnapshot(), createdAt: beforeReset };
  await updateAccountPreferences(userId, parseAccountPreferencesInput({ firstCardAdditionOnboardingCompleted: true }));
  await resetOnboarding(userId);
  const afterReset = new Date(Date.now() + 1_000).toISOString();

  assert.equal((await push(delayedPush, afterReset)).operations[0]?.status, "applied");
  assert.equal(await completed(userId), false);
  const delayedBootstrapResult = await bootstrap(bootstrapWorkspace.workspaceId, delayedBootstrap, afterReset);
  assert.equal(delayedBootstrapResult.mode, "push");
  assert.equal(delayedBootstrapResult.appliedEntriesCount, 1);
  assert.equal(await completed(userId), false);

  assert.equal((await push({ ...createCardSnapshot(), createdAt: afterReset }, afterReset)).operations[0]?.status, "applied");
  assert.equal(await completed(userId), true);
  await resetOnboarding(userId);
  const freshWorkspace = await createWorkspaceForUser(userId, "Fresh bootstrap");
  const afterSecondReset = new Date(Date.now() + 1_000).toISOString();
  const freshBootstrapResult = await bootstrap(
    freshWorkspace.workspaceId, { ...createCardSnapshot(), createdAt: afterSecondReset }, afterSecondReset,
  );
  assert.equal(freshBootstrapResult.mode, "push");
  assert.equal(freshBootstrapResult.appliedEntriesCount, 1);
  assert.equal(await completed(userId), true);
});

test("a server card batch completes the card guide only if its inserts commit", async () => {
  const scope = await createAccount();
  const replicaId = await ensureWorkspaceReplica({
    ...scope, installationId: randomUUID(), platform: "web", appVersion: null,
    osName: null, deviceType: null, isAutomation: false, isTestDistribution: false,
  });
  const item = (frontText: string) => ({
    input: { frontText, backText: "Answer", tags: [] },
    metadata: { lastModifiedByReplicaId: replicaId, clientUpdatedAt: now, lastOperationId: randomUUID() },
  });

  await assert.rejects(createCards(scope.userId, scope.workspaceId, [item("First"), item(" ")], null), /frontText must not be empty/);
  assert.equal(await completed(scope.userId), false);
  await createCards(scope.userId, scope.workspaceId, [item("First"), item("Second")], null);
  assert.equal(await completed(scope.userId), true);
});

test("a server save waits for an overlapping reset of a completed card guide", { timeout: 10_000 }, async () => {
  const scope = await createAccount();
  const replicaId = await ensureWorkspaceReplica({
    ...scope, installationId: randomUUID(), platform: "web", appVersion: null,
    osName: null, deviceType: null, isAutomation: false, isTestDistribution: false,
  });
  await updateAccountPreferences(scope.userId, parseAccountPreferencesInput({ firstCardAdditionOnboardingCompleted: true }));
  const ownerPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL });
  const blocker = await ownerPool.connect();
  let save: Promise<PromiseSettledResult<ReadonlyArray<Card>>[]> | undefined;
  let saveFinished = false;
  try {
    await blocker.query("BEGIN");
    const { rows } = await blocker.query<{ pid: number }>(
      `UPDATE org.card_addition_onboarding SET completed = FALSE, reset_at = pg_catalog.clock_timestamp()
       WHERE user_id = $1 RETURNING pg_catalog.pg_backend_pid() AS pid`,
      [scope.userId],
    );
    assert.equal(rows.length, 1);
    save = Promise.allSettled([createCards(scope.userId, scope.workspaceId, [{
      input: { frontText: "Saved during reset", backText: "Answer", tags: [] },
      metadata: { lastModifiedByReplicaId: replicaId, clientUpdatedAt: now, lastOperationId: randomUUID() },
    }], null)]).then((result) => {
      saveFinished = true;
      return result;
    });

    const signal = AbortSignal.timeout(4_000);
    for (;;) {
      const waiting = await ownerPool.query(
        `SELECT 1 FROM pg_catalog.pg_stat_activity
         WHERE usename = 'backend_app' AND wait_event_type = 'Lock'
           AND $1 = ANY(pg_catalog.pg_blocking_pids(pid))`,
        [rows[0].pid],
      );
      if (waiting.rowCount === 1) break;
      assert.equal(saveFinished, false, "Card save finished before the reset committed.");
      await delay(20, undefined, { signal });
    }
    await blocker.query("COMMIT");
    const [result] = await save;
    if (result.status === "rejected") throw result.reason;
    assert.equal(result.value.length, 1);
    assert.equal(await completed(scope.userId), true);
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
    await save;
    await ownerPool.end();
  }
});

const portableCard = {
  frontText: "Imported prompt", backText: "Answer", tags: [], cardType: "basic", metadata: { version: 1, source: null },
};

function packageBytes(
  cards: ReadonlyArray<typeof portableCard>,
  media: Readonly<Record<string, Uint8Array>>,
): Uint8Array {
  return zipSync({ "cards.json": strToU8(JSON.stringify({ formatVersion: 1, cards })), ...media });
}

async function createPackageImportInput(bytes: Uint8Array): Promise<WorkspacePackageImportConfirmInput> {
  const scope = await createAccount();
  const replicaId = await ensureWorkspaceReplica({
    ...scope, installationId: randomUUID(), platform: "web", appVersion: null,
    osName: null, deviceType: null, isAutomation: false, isTestDistribution: false,
  });
  const importId = randomUUID();
  return {
    ...scope,
    options: { addImportTag: false, importTag: "", removeTags: [], importedAt: now, importId },
    createdAt: now,
    clientUpdatedAt: now,
    lastModifiedByReplicaId: replicaId,
    operationIdPrefix: importId,
    packageBytes: bytes,
    observationScope: createBackendObservationScope(
      "backend-api", null, null, null, scope.userId, scope.workspaceId, null, null, null, null, null,
    ),
  };
}

test("empty and replayed workspace package imports leave the card guide pending", async () => {
  const input = await createPackageImportInput(packageBytes([portableCard], {}));
  const { userId, workspaceId, options: { importId }, lastModifiedByReplicaId } = input;
  const empty = await confirmWorkspacePackageImport({ ...input, operationIdPrefix: randomUUID(), packageBytes: packageBytes([], {}) });
  assert.equal(empty.summary.cardCount, 0);
  assert.equal(await completed(userId), false);

  const [first, concurrentReplay] = await Promise.all([
    confirmWorkspacePackageImport(input), confirmWorkspacePackageImport(input),
  ]);
  assert.equal(first.summary.cardCount, 1);
  assert.deepEqual(concurrentReplay, first);
  assert.equal(await completed(userId), true);
  const ownerPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL });
  try {
    assert.equal((await ownerPool.query(
      "SELECT card_id FROM content.cards WHERE workspace_id = $1 AND metadata->'source'->>'importId' = $2",
      [workspaceId, importId],
    )).rowCount, 1);
  } finally {
    await ownerPool.end();
  }

  await resetOnboarding(userId);
  assert.deepEqual(await confirmWorkspacePackageImport(input), first);
  await assert.rejects(
    confirmWorkspacePackageImport({ ...input, packageBytes: packageBytes([{ ...portableCard, frontText: "Different" }], {}) }),
    (error: unknown) => error instanceof HttpError && error.statusCode === 409,
  );
  const importedCard = first.cards[0];
  assert.ok(importedCard);
  await deleteCard(userId, workspaceId, importedCard.cardId, {
    clientUpdatedAt: "2026-11-25T10:01:00.000Z",
    lastModifiedByReplicaId,
    lastOperationId: randomUUID(),
  });
  const replayAfterDeletion = await confirmWorkspacePackageImport(input);
  assert.deepEqual(replayAfterDeletion.cards, []);
  assert.deepEqual(replayAfterDeletion.summary, first.summary);
  assert.equal(await completed(userId), false);
});

test("workspace package claims before uploading and resumes the same package after partial media failure", {
  timeout: 15_000,
}, async (t) => {
  const createPng = (background: string) => sharp({
    create: { width: 64, height: 64, channels: 3, background },
  }).png().toBuffer();
  const [red, green, blue] = await Promise.all([createPng("#e92b4b"), createPng("#38d138"), createPng("#381be8")]);
  const card = { ...portableCard, frontText: "Compare ![one](media/images/one.png) with ![two](media/images/two.png)" };
  const makePackage = (firstImage: Buffer) => packageBytes([card], {
    "media/images/one.png": firstImage,
    "media/images/two.png": green,
  });
  const input = await createPackageImportInput(makePackage(red));
  const conflicting = { ...input, packageBytes: makePackage(blue) };
  const previousBucket = process.env.MEDIA_ASSETS_S3_BUCKET_NAME;
  process.env.MEDIA_ASSETS_S3_BUCKET_NAME = "workspace-package-import-integration";
  t.after(() => {
    if (previousBucket === undefined) delete process.env.MEDIA_ASSETS_S3_BUCKET_NAME;
    else process.env.MEDIA_ASSETS_S3_BUCKET_NAME = previousBucket;
  });

  let markSecondUpload!: () => void;
  let interruptUpload!: () => void;
  const secondUploadStarted = new Promise<void>((resolve) => { markSecondUpload = resolve; });
  const uploadInterruption = new Promise<void>((resolve) => { interruptUpload = resolve; });
  const keys: Array<string> = [];
  let failSecondImage = true;
  t.mock.method(S3Client.prototype, "send", async (command: PutObjectCommand) => {
    assert.ok(command instanceof PutObjectCommand);
    assert.ok(command.input.Key);
    keys.push(command.input.Key);
    if (keys.length > 1 && failSecondImage) {
      markSecondUpload();
      await uploadInterruption;
      throw new Error("Simulated storage failure on the second image");
    }
    return {};
  });

  const ownerPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL, statement_timeout: 3_000 });
  const readMediaIds = async () => (await ownerPool.query<{ media_asset_id: string }>(
    "SELECT media_asset_id FROM content.media_assets WHERE workspace_id = $1 AND deleted_at IS NULL ORDER BY media_asset_id",
    [input.workspaceId],
  )).rows.map((row) => row.media_asset_id);
  const readReceipt = async () => (await ownerPool.query<{ import_result: object | null }>(
    "SELECT import_result FROM sync.workspace_package_import_receipts WHERE workspace_id = $1 AND user_id = $2 AND operation_id_prefix = $3",
    [input.workspaceId, input.userId, input.operationIdPrefix],
  )).rows;
  const first = confirmWorkspacePackageImport(input);
  const settled = Promise.allSettled([first]);
  try {
    await Promise.race([
      secondUploadStarted,
      first.then(() => { throw new Error("Import completed before the second image could be interrupted."); }),
    ]);
    assert.deepEqual(await readReceipt(), [{ import_result: null }]);
    const partialMedia = await readMediaIds();
    assert.equal(partialMedia.length, 1);
    await assert.rejects(confirmWorkspacePackageImport(conflicting), (error: unknown) =>
      error instanceof HttpError && error.statusCode === 409 && error.code === "WORKSPACE_PACKAGE_IMPORT_OPERATION_CONFLICT");
    assert.equal(keys.length, 2);
    assert.deepEqual(await readMediaIds(), partialMedia);

    interruptUpload();
    await assert.rejects(first, (error: unknown) =>
      error instanceof HttpError && error.code === "MEDIA_ASSET_STORAGE_UNAVAILABLE"
      && error.message.includes("media/images/two.png"));
    const failedAttemptCount = keys.length;
    failSecondImage = false;
    assert.equal(await completed(input.userId), false);
    assert.deepEqual(await readReceipt(), [{ import_result: null }]);

    const resumed = await confirmWorkspacePackageImport(input);
    assert.equal(resumed.summary.cardCount, 1);
    assert.equal(resumed.summary.importedMediaAssetCount, 2);
    assert.equal(resumed.importedMediaAssets[0]?.mediaAsset.mediaAssetId, partialMedia[0]);
    assert.equal(keys.length, failedAttemptCount + 1);
    assert.equal(keys.at(-1), keys[1]);
    assert.equal((await readMediaIds()).length, 2);
    assert.ok((await readReceipt())[0]?.import_result);
    assert.equal(await completed(input.userId), true);
    assert.deepEqual(await confirmWorkspacePackageImport(input), resumed);
    assert.equal(keys.length, failedAttemptCount + 1);
  } finally {
    interruptUpload();
    await settled;
    await ownerPool.end();
  }
});
