import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import type { CardRow } from "../../cards/types";
import type { DatabaseExecutor, SqlValue, WorkspaceDatabaseScope } from "../../database";
import type { MediaAssetRow } from "../../mediaAssets/types";
import { HttpError } from "../../shared/errors";
import {
  attachCardImage,
  computeCardImageRevision,
  listCardImages,
  removeCardImage,
  type CardImageServiceDependencies,
  type CardImageTrustedScope,
} from "./service";

const userId = "user-card-image-service";
const workspaceId = "11111111-1111-4111-8111-111111111111";
const cardId = "22222222-2222-4222-8222-222222222222";
const agentReplicaId = "33333333-3333-4333-8333-333333333333";
const deviceReplicaId = "44444444-4444-4444-8444-444444444444";
const assetA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const assetB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const assetC = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const assetD = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const storedAt = "2026-11-30T10:00:00.000Z";
const now = "2026-11-30T12:00:00.000Z";

const scope: CardImageTrustedScope = { userId, workspaceId, replicaId: agentReplicaId };

type QueryKind =
  | "check-replica"
  | "ensure-hot-metadata"
  | "lock-hot-metadata"
  | "lock-card"
  | "read-card"
  | "load-media"
  | "update-card"
  | "record-hot-change"
  | "unexpected";

type QueryRecord = Readonly<{ kind: QueryKind; text: string; params: ReadonlyArray<SqlValue> }>;

function classifyQuery(text: string): QueryKind {
  if (text.includes("UPDATE content.cards")) return "update-card";
  if (text.includes("FROM sync.workspace_replicas")) return "check-replica";
  if (text.includes("INSERT INTO sync.workspace_sync_metadata")) return "ensure-hot-metadata";
  if (text.includes("FROM sync.workspace_sync_metadata")) return "lock-hot-metadata";
  if (text.includes("INSERT INTO sync.hot_changes")) return "record-hot-change";
  if (text.includes("content.media_assets")) return "load-media";
  if (text.includes("FROM content.cards")) return text.includes("FOR UPDATE") ? "lock-card" : "read-card";
  return "unexpected";
}

function createCardRow(overrides: Partial<CardRow>): CardRow {
  return {
    card_id: cardId,
    front_text: "What does the Krebs cycle produce?",
    back_text: "ATP, NADH and FADH2.",
    card_type: "basic",
    status: "active",
    metadata: { version: 1, source: null },
    tags: ["biology"],
    effort_level: "fast",
    due_at: null,
    created_at: storedAt,
    reps: 3,
    lapses: 1,
    fsrs_card_state: "new",
    fsrs_step_index: null,
    fsrs_stability: null,
    fsrs_difficulty: null,
    fsrs_last_reviewed_at: null,
    fsrs_scheduled_days: null,
    client_updated_at: storedAt,
    last_modified_by_replica_id: deviceReplicaId,
    last_operation_id: "device-operation-1",
    updated_at: storedAt,
    deleted_at: null,
    ...overrides,
  };
}

function createMediaRow(mediaAssetId: string, overrides: Partial<MediaAssetRow>): MediaAssetRow {
  return {
    media_asset_id: mediaAssetId,
    workspace_id: workspaceId,
    media_blob_id: `blob-${mediaAssetId}`,
    mime_type: "image/jpeg",
    size_bytes: "20480",
    sha256: "f".repeat(64),
    storage_key: `media/blobs/${mediaAssetId}`,
    blob_normalization_version: "image-jpeg-card-v1",
    blob_created_at: storedAt,
    blob_updated_at: storedAt,
    source_url: null,
    created_at: storedAt,
    client_updated_at: storedAt,
    last_modified_by_replica_id: deviceReplicaId,
    last_operation_id: "media-operation",
    updated_at: storedAt,
    deleted_at: null,
    ...overrides,
  };
}

type FakeDatabase = {
  card: CardRow | null;
  mediaRows: ReadonlyArray<MediaAssetRow>;
  replicaIds: ReadonlyArray<string>;
  queries: Array<QueryRecord>;
  transactions: Array<Readonly<{ mode: "write" | "read"; scope: WorkspaceDatabaseScope }>>;
};

function createQueryResult<Row extends pg.QueryResultRow>(rows: ReadonlyArray<unknown>): pg.QueryResult<Row> {
  return { command: "", rowCount: rows.length, oid: 0, fields: [], rows: rows as Array<Row> };
}

/**
 * Stands in for Postgres at the statement level, so the service runs against the real card writer
 * (`updateCardInExecutor`) and its real statements. The card update is applied to the held row the
 * way the statement itself would apply it, which is what lets a test assert the stored result.
 */
function createFakeDatabase(initial: Pick<FakeDatabase, "card" | "mediaRows">): Readonly<{
  database: FakeDatabase;
  dependencies: CardImageServiceDependencies;
}> {
  const database: FakeDatabase = {
    card: initial.card,
    mediaRows: initial.mediaRows,
    replicaIds: [agentReplicaId],
    queries: [],
    transactions: [],
  };
  const executor: DatabaseExecutor = {
    async query<Row extends pg.QueryResultRow>(text: string, params: ReadonlyArray<SqlValue>): Promise<pg.QueryResult<Row>> {
      const kind = classifyQuery(text);
      database.queries.push({ kind, text, params });
      switch (kind) {
        case "check-replica":
          return createQueryResult(database.replicaIds.includes(String(params[1])) ? [{ ok: 1 }] : []);
        case "ensure-hot-metadata":
          return createQueryResult([]);
        case "lock-hot-metadata":
          return createQueryResult([{ workspace_id: workspaceId }]);
        case "lock-card":
        case "read-card":
          return createQueryResult(
            database.card !== null
              && params[0] === workspaceId
              && params[1] === cardId
              && !(text.includes("deleted_at IS NULL") && database.card.deleted_at !== null)
              ? [database.card]
              : [],
          );
        case "load-media": {
          const requested = params[1];
          const requestedIds = Array.isArray(requested) ? requested.map(String) : [String(requested)];
          return createQueryResult(
            database.mediaRows.filter((row) => row.workspace_id === params[0] && requestedIds.includes(row.media_asset_id)),
          );
        }
        case "update-card": {
          const previous = database.card;
          if (previous === null || previous.deleted_at !== null) {
            return createQueryResult([]);
          }
          const column = /SET (front_text|back_text) = \$1,/u.exec(text)?.[1];
          assert.ok(column === "front_text" || column === "back_text", `one text column must be assigned first: ${text}`);
          const updated: CardRow = {
            ...previous,
            [column]: String(params[0]),
            metadata: JSON.parse(String(params[1])) as CardRow["metadata"],
            client_updated_at: String(params[2]),
            last_modified_by_replica_id: String(params[3]),
            last_operation_id: String(params[4]),
            updated_at: now,
          };
          database.card = updated;
          return createQueryResult([{
            ...updated,
            previous_front_text: previous.front_text,
            previous_back_text: previous.back_text,
            previous_tags: previous.tags,
          }]);
        }
        case "record-hot-change":
          return createQueryResult([{ change_id: "7" }]);
        default:
          throw new Error(`Unexpected query: ${text}`);
      }
    },
  };
  let operationCount = 0;
  return {
    database,
    dependencies: {
      runWriteTransaction: async (transactionScope, callback) => {
        database.transactions.push({ mode: "write", scope: transactionScope });
        return callback(executor);
      },
      runReadTransaction: async (transactionScope, callback) => {
        database.transactions.push({ mode: "read", scope: transactionScope });
        return callback(executor);
      },
      now: () => new Date(now),
      createOperationId: (action) => {
        operationCount += 1;
        return `card-image-${action}-test-${operationCount}`;
      },
    },
  };
}

function kinds(database: FakeDatabase): ReadonlyArray<QueryKind> {
  return database.queries.map((query) => query.kind);
}

function expectHttpError(statusCode: number, code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.statusCode, statusCode);
    return true;
  };
}

function assertNoWrites(database: FakeDatabase): void {
  assert.equal(kinds(database).includes("update-card"), false, "no card update");
  assert.equal(kinds(database).includes("record-hot-change"), false, "no sync change");
  assert.equal(database.queries.some((query) => /\b(DELETE|INSERT INTO content|UPDATE content\.media)/u.test(query.text)), false);
}

test("attach appends to the back by default through the standard card writer", async () => {
  const card = createCardRow({});
  const { database, dependencies } = createFakeDatabase({ card, mediaRows: [createMediaRow(assetA, {})] });

  const result = await attachCardImage(scope, {
    cardId: cardId.toUpperCase(),
    mediaAssetId: assetA,
    altText: "Krebs cycle: inputs and outputs",
  }, dependencies);

  const expectedBackText = `ATP, NADH and FADH2.\n\n![Krebs cycle: inputs and outputs](fcasset:${assetA})`;
  assert.deepEqual(database.transactions, [{ mode: "write", scope: { userId, workspaceId } }]);
  // The workspace sync lock is taken before the card row, the order every card writer uses, and the
  // card and the asset are both read under it before anything is written.
  assert.deepEqual(kinds(database), [
    "check-replica",
    "ensure-hot-metadata",
    "lock-hot-metadata",
    "lock-card",
    "load-media",
    "ensure-hot-metadata",
    "lock-hot-metadata",
    "lock-card",
    "update-card",
    "record-hot-change",
  ]);

  const update = database.queries.find((query) => query.kind === "update-card");
  assert.ok(update !== undefined);
  // Narrow: the one side's text, the provenance metadata the writer always merges, and the sync
  // stamp. Nothing about the other side, tags, or scheduling is assigned.
  const assignments = /UPDATE content\.cards SET (.*) FROM previous WHERE/u.exec(update.text)?.[1] ?? "";
  assert.match(assignments, /^back_text = \$1, metadata = \$2::jsonb, status_lww = COALESCE\(\$9::jsonb, status_lww\)/u);
  assert.doesNotMatch(assignments, /front_text|tags|due_at|fsrs_|reps|lapses|card_type|deleted_at/u);
  assert.deepEqual(update.params, [
    expectedBackText,
    JSON.stringify({ version: 1, source: null }),
    now,
    agentReplicaId,
    "card-image-attach-test-1",
    workspaceId,
    cardId,
    null,
    null,
  ]);

  assert.equal(database.card?.back_text, expectedBackText);
  assert.equal(database.card?.front_text, card.front_text);
  const revision = computeCardImageRevision({
    clientUpdatedAt: now,
    lastModifiedByReplicaId: agentReplicaId,
    lastOperationId: "card-image-attach-test-1",
  });
  assert.deepEqual(result, {
    workspaceId,
    cardId,
    side: "back",
    applied: true,
    revision,
    image: {
      side: "back",
      position: 1,
      mediaAssetId: assetA,
      altText: "Krebs cycle: inputs and outputs",
      status: "ready",
      metadata: { mimeType: "image/jpeg", sizeBytes: 20480, sha256: "f".repeat(64), createdAt: storedAt },
    },
  });
  assert.notEqual(revision, computeCardImageRevision({
    clientUpdatedAt: storedAt,
    lastModifiedByReplicaId: deviceReplicaId,
    lastOperationId: "device-operation-1",
  }));
});

test("attach honours side, prepend and replacement placement on the latest locked text", async () => {
  const front = `![Old cue](fcasset:${assetA}) Which pathway is this?`;
  const { database, dependencies } = createFakeDatabase({
    card: createCardRow({ front_text: front }),
    mediaRows: [createMediaRow(assetA, {}), createMediaRow(assetB, {}), createMediaRow(assetC, {})],
  });

  const prepended = await attachCardImage(scope, {
    cardId,
    side: "front",
    mediaAssetId: assetB,
    altText: "Unlabelled pathway outline",
    placement: { mode: "prepend" },
  }, dependencies);
  assert.equal(database.card?.front_text, `![Unlabelled pathway outline](fcasset:${assetB})\n\n${front}`);
  assert.equal(prepended.image.position, 1);
  assert.equal(prepended.side, "front");

  const replaced = await attachCardImage(scope, {
    cardId,
    side: "front",
    mediaAssetId: assetC,
    altText: "Mitochondrion cross-section",
    placement: { mode: "replace", position: 2, expectedMediaAssetId: assetA },
    expectedRevision: prepended.revision,
  }, dependencies);
  assert.equal(
    database.card?.front_text,
    `![Unlabelled pathway outline](fcasset:${assetB})\n\n![Mitochondrion cross-section](fcasset:${assetC}) Which pathway is this?`,
  );
  assert.equal(replaced.image.position, 2);
  assert.equal(database.card?.back_text, "ATP, NADH and FADH2.");
  assert.equal(database.queries.filter((query) => query.kind === "update-card").every((query) => /SET front_text = \$1,/u.test(query.text)), true);
});

test("attach never moves the sync stamp backwards past a future-dated device write", async () => {
  const { database, dependencies } = createFakeDatabase({
    card: createCardRow({ client_updated_at: "2099-01-01T00:00:00.000Z" }),
    mediaRows: [createMediaRow(assetA, {})],
  });

  await attachCardImage(scope, { cardId, mediaAssetId: assetA, altText: "Krebs cycle overview" }, dependencies);
  assert.equal(database.card?.client_updated_at, "2099-01-01T00:00:00.001Z");
});

test("attach is a no-op without writes when the side already shows the asset", async () => {
  const backText = `Answer\n\n![Already here](fcasset:${assetA})`;
  const { database, dependencies } = createFakeDatabase({
    card: createCardRow({ back_text: backText }),
    mediaRows: [createMediaRow(assetA, {})],
  });

  const result = await attachCardImage(scope, { cardId, mediaAssetId: assetA, altText: "Retried attach call" }, dependencies);
  assert.equal(result.applied, false);
  assert.equal(result.image.position, 1);
  assert.equal(result.image.altText, "Already here");
  assert.equal(result.revision, computeCardImageRevision({
    clientUpdatedAt: storedAt,
    lastModifiedByReplicaId: deviceReplicaId,
    lastOperationId: "device-operation-1",
  }));
  assert.equal(database.card?.back_text, backText);
  assertNoWrites(database);
});

test("attach refuses a stale revision before writing", async () => {
  const { database, dependencies } = createFakeDatabase({ card: createCardRow({}), mediaRows: [createMediaRow(assetA, {})] });

  await assert.rejects(
    attachCardImage(scope, {
      cardId,
      mediaAssetId: assetA,
      altText: "Krebs cycle overview",
      expectedRevision: "0".repeat(32),
    }, dependencies),
    expectHttpError(409, "CARD_IMAGE_REVISION_CONFLICT"),
  );
  assertNoWrites(database);
});

test("attach checks the replica, the card and a ready image inside the caller's workspace", async () => {
  const cases: ReadonlyArray<Readonly<{
    label: string;
    card: CardRow | null;
    mediaRows: ReadonlyArray<MediaAssetRow>;
    replicaIds: ReadonlyArray<string>;
    statusCode: number;
    code: string;
  }>> = [
    { label: "foreign replica", card: createCardRow({}), mediaRows: [createMediaRow(assetA, {})], replicaIds: [], statusCode: 400, code: "MEDIA_ASSET_REPLICA_INVALID" },
    { label: "missing card", card: null, mediaRows: [createMediaRow(assetA, {})], replicaIds: [agentReplicaId], statusCode: 404, code: "CARD_IMAGE_CARD_NOT_FOUND" },
    { label: "deleted card", card: createCardRow({ deleted_at: storedAt }), mediaRows: [createMediaRow(assetA, {})], replicaIds: [agentReplicaId], statusCode: 404, code: "CARD_IMAGE_CARD_NOT_FOUND" },
    { label: "missing asset", card: createCardRow({}), mediaRows: [], replicaIds: [agentReplicaId], statusCode: 404, code: "CARD_IMAGE_MEDIA_NOT_FOUND" },
    { label: "deleted asset", card: createCardRow({}), mediaRows: [createMediaRow(assetA, { deleted_at: storedAt })], replicaIds: [agentReplicaId], statusCode: 404, code: "CARD_IMAGE_MEDIA_NOT_FOUND" },
    { label: "asset of another workspace", card: createCardRow({}), mediaRows: [createMediaRow(assetA, { workspace_id: "99999999-9999-4999-8999-999999999999" })], replicaIds: [agentReplicaId], statusCode: 404, code: "CARD_IMAGE_MEDIA_NOT_FOUND" },
    { label: "not an image", card: createCardRow({}), mediaRows: [createMediaRow(assetA, { mime_type: "audio/mpeg" })], replicaIds: [agentReplicaId], statusCode: 415, code: "CARD_IMAGE_MEDIA_NOT_IMAGE" },
  ];

  for (const testCase of cases) {
    const { database, dependencies } = createFakeDatabase({ card: testCase.card, mediaRows: testCase.mediaRows });
    database.replicaIds = testCase.replicaIds;
    await assert.rejects(
      attachCardImage(scope, { cardId, mediaAssetId: assetA, altText: "Krebs cycle overview" }, dependencies),
      expectHttpError(testCase.statusCode, testCase.code),
      testCase.label,
    );
    assertNoWrites(database);
    // Every scope read names the trusted workspace, never one taken from the request.
    for (const query of database.queries) {
      assert.equal(query.params[0], workspaceId, `${testCase.label}: ${query.kind}`);
    }
  }
});

test("invalid requests are refused before a transaction opens", async () => {
  const { database, dependencies } = createFakeDatabase({ card: createCardRow({}), mediaRows: [createMediaRow(assetA, {})] });
  const valid = { cardId, mediaAssetId: assetA, altText: "Krebs cycle overview" };

  await assert.rejects(attachCardImage(scope, { ...valid, cardId: "not-a-uuid" }, dependencies), (error: unknown) => error instanceof HttpError && error.statusCode === 400);
  await assert.rejects(attachCardImage(scope, { ...valid, mediaAssetId: "asset-1" }, dependencies), (error: unknown) => error instanceof HttpError && error.statusCode === 400);
  await assert.rejects(attachCardImage(scope, { ...valid, altText: "image" }, dependencies), expectHttpError(400, "CARD_IMAGE_ALT_TEXT_INVALID"));
  await assert.rejects(
    attachCardImage(scope, { ...valid, side: "top" as "front" }, dependencies),
    expectHttpError(400, "CARD_IMAGE_SIDE_INVALID"),
  );
  await assert.rejects(
    attachCardImage(scope, { ...valid, placement: { mode: "middle" } as unknown as { mode: "append" } }, dependencies),
    expectHttpError(400, "CARD_IMAGE_PLACEMENT_INVALID"),
  );
  await assert.rejects(
    removeCardImage(scope, { cardId, position: 0, expectedMediaAssetId: assetA }, dependencies),
    expectHttpError(400, "CARD_IMAGE_POSITION_INVALID"),
  );
  await assert.rejects(
    attachCardImage({ ...scope, replicaId: "not-a-replica" }, valid, dependencies),
    (error: unknown) => error instanceof HttpError && error.statusCode === 400,
  );
  assert.deepEqual(database.transactions, []);
  assert.deepEqual(database.queries, []);
});

test("list reports side, position, alt text, status and metadata without writing", async () => {
  const nonUuidId = "imported-legacy-asset";
  const { database, dependencies } = createFakeDatabase({
    card: createCardRow({
      front_text: `![Front cue](fcasset:${assetA}) Which cycle?`,
      back_text: [
        `![Ready diagram](fcasset:${assetB}) ![Still preparing](fcasset:${assetC}?state=pending)`,
        "",
        "```",
        `![inside code](fcasset:${assetD})`,
        "```",
        "",
        `![Gone](fcasset:${assetD}) ![Sound](fcasset:${assetA}) ![Legacy](fcasset:${nonUuidId})`,
        "",
        `![Failed render](fcasset:${assetA}?state=failed)`,
      ].join("\n"),
    }),
    mediaRows: [
      createMediaRow(assetA, { mime_type: "audio/mpeg" }),
      createMediaRow(assetB, { mime_type: "image/png", size_bytes: 512 }),
      createMediaRow(assetD, { deleted_at: storedAt }),
    ],
  });

  const result = await listCardImages({ userId, workspaceId }, { cardId }, dependencies);

  assert.deepEqual(database.transactions, [{ mode: "read", scope: { userId, workspaceId } }]);
  assert.deepEqual(kinds(database), ["read-card", "load-media"]);
  // One lookup for the whole card, and only for ids the uuid column can hold.
  assert.deepEqual(database.queries[1]?.params, [workspaceId, [assetA, assetB, assetD]]);
  assertNoWrites(database);

  const pngMetadata = { mimeType: "image/png", sizeBytes: 512, sha256: "f".repeat(64), createdAt: storedAt };
  assert.deepEqual(result, {
    workspaceId,
    cardId,
    revision: computeCardImageRevision({
      clientUpdatedAt: storedAt,
      lastModifiedByReplicaId: deviceReplicaId,
      lastOperationId: "device-operation-1",
    }),
    images: [
      { side: "front", position: 1, mediaAssetId: assetA, altText: "Front cue", status: "not_image", metadata: null },
      { side: "back", position: 1, mediaAssetId: assetB, altText: "Ready diagram", status: "ready", metadata: pngMetadata },
      { side: "back", position: 2, mediaAssetId: assetC, altText: "Still preparing", status: "pending", metadata: null },
      { side: "back", position: 3, mediaAssetId: assetD, altText: "Gone", status: "deleted", metadata: null },
      { side: "back", position: 4, mediaAssetId: assetA, altText: "Sound", status: "not_image", metadata: null },
      { side: "back", position: 5, mediaAssetId: nonUuidId, altText: "Legacy", status: "missing", metadata: null },
      { side: "back", position: 6, mediaAssetId: assetA, altText: "Failed render", status: "failed", metadata: null },
    ],
  });

  const backOnly = await listCardImages({ userId, workspaceId }, { cardId, side: "back" }, dependencies);
  assert.deepEqual(backOnly.images.map((image) => image.side), ["back", "back", "back", "back", "back", "back"]);
});

test("list refuses a card outside the workspace or deleted", async () => {
  for (const card of [null, createCardRow({ deleted_at: storedAt })]) {
    const { database, dependencies } = createFakeDatabase({ card, mediaRows: [] });
    await assert.rejects(listCardImages({ userId, workspaceId }, { cardId }, dependencies), expectHttpError(404, "CARD_IMAGE_CARD_NOT_FOUND"));
    assert.deepEqual(kinds(database), ["read-card"]);
  }
});

test("remove detaches exactly the selected occurrence and never touches the shared asset", async () => {
  const backText = `Answer\n\n![Shared diagram](fcasset:${assetA}) ![Second diagram](fcasset:${assetB})\n\n\`\`\`\n![code](fcasset:${assetA})\n\`\`\``;
  const { database, dependencies } = createFakeDatabase({
    card: createCardRow({ back_text: backText, front_text: `Cue ![Shared diagram](fcasset:${assetA})` }),
    mediaRows: [createMediaRow(assetA, {}), createMediaRow(assetB, {})],
  });
  const listed = await listCardImages({ userId, workspaceId }, { cardId }, dependencies);
  database.queries.length = 0;

  const result = await removeCardImage(scope, {
    cardId,
    position: 1,
    expectedMediaAssetId: assetA,
    expectedRevision: listed.revision,
  }, dependencies);

  assert.equal(database.card?.back_text, `Answer\n\n![Second diagram](fcasset:${assetB})\n\n\`\`\`\n![code](fcasset:${assetA})\n\`\`\``);
  assert.equal(database.card?.front_text, `Cue ![Shared diagram](fcasset:${assetA})`);
  // Detaching is a card text edit only: the asset row and its bytes stay for every other reference.
  assert.deepEqual(kinds(database), [
    "check-replica",
    "ensure-hot-metadata",
    "lock-hot-metadata",
    "lock-card",
    "ensure-hot-metadata",
    "lock-hot-metadata",
    "lock-card",
    "update-card",
    "record-hot-change",
  ]);
  assert.equal(database.queries.some((query) => /media_assets|media_blobs|DELETE/u.test(query.text)), false);
  assert.deepEqual(database.mediaRows.map((row) => [row.media_asset_id, row.deleted_at]), [[assetA, null], [assetB, null]]);
  assert.deepEqual(result, {
    workspaceId,
    cardId,
    side: "back",
    revision: computeCardImageRevision({
      clientUpdatedAt: now,
      lastModifiedByReplicaId: agentReplicaId,
      lastOperationId: "card-image-remove-test-1",
    }),
    removed: { position: 1, mediaAssetId: assetA, altText: "Shared diagram" },
    remainingImageCount: 1,
    mediaAssetRetained: true,
  });
});

test("remove refuses stale selections and an empty front without writing", async () => {
  const { database, dependencies } = createFakeDatabase({
    card: createCardRow({ front_text: `![Only content](fcasset:${assetA})`, back_text: `![Diagram](fcasset:${assetB})` }),
    mediaRows: [],
  });

  await assert.rejects(
    removeCardImage(scope, { cardId, side: "front", position: 1, expectedMediaAssetId: assetA }, dependencies),
    expectHttpError(409, "CARD_IMAGE_FRONT_WOULD_BE_EMPTY"),
  );
  await assert.rejects(
    removeCardImage(scope, { cardId, position: 1, expectedMediaAssetId: assetA }, dependencies),
    expectHttpError(409, "CARD_IMAGE_OCCURRENCE_MISMATCH"),
  );
  await assert.rejects(
    removeCardImage(scope, { cardId, position: 1, expectedMediaAssetId: assetB, expectedRevision: "f".repeat(32) }, dependencies),
    expectHttpError(409, "CARD_IMAGE_REVISION_CONFLICT"),
  );
  assertNoWrites(database);

  // The back may become empty: only the front is required to hold a prompt.
  const removed = await removeCardImage(scope, { cardId, position: 1, expectedMediaAssetId: assetB }, dependencies);
  assert.equal(database.card?.back_text, "");
  assert.equal(removed.remainingImageCount, 0);
});
