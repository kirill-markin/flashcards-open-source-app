import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { resolveAgentConnectionReviewReplica, submitAgentReview } from "../../agent/reviews";
import { ensureAgentSyncReplica } from "../../agent/syncIdentity";
import { runSqlExecute, runSqlQuery } from "../../aiTools/agentSql";
import { createAgentEnvelopeResultMeasure } from "../../aiTools/agentSql/resultBudget";
import { deleteAccountConfirmationText, deleteAccountForAuthenticatedUser } from "../../auth/accountDeletion";
import { ensureCognitoUserProfile } from "../../auth/ensureUser";
import { createCards, upsertCardSnapshotInExecutor, type CardMetadata, type CardSnapshotInput } from "../../cards";
import { transactionWithWorkspaceScope } from "../../database";
import { unsafeTransaction } from "../../database/unsafe";
import { authenticateGuestSession, completeGuestUpgrade, createGuestSession, linkGuestAnalyticsIdentity } from "../../guestAuth";
import { parseSyncBootstrapInput, parseSyncPushInput } from "../../sync/contracts/input";
import { ensureSystemWorkspaceReplica, ensureWorkspaceReplica } from "../../sync/identity/replica";
import { processSyncBootstrap } from "../../sync/replication/bootstrap";
import { processSyncPush } from "../../sync/replication/push";
import { createWorkspaceForUser } from "../../workspaces";
import { persistWorkspacePackageImportCards } from "../../workspacePackages/import/apply/importCards";
import { planWorkspacePackageImport } from "../../workspacePackages/import/planning/importPlan";
import { parseWorkspacePackageCardsJsonV1 } from "../../workspacePackages/types";
import { anonymizeProductAnalyticsInExecutor } from "../accountDeletion";
import type { ProductAnalyticsEventProperties } from "../catalog";
import { insertProductAnalyticsEvents } from "../writer";
import { createAgentToolBackfillRow, runWithAgentToolCall, runWithAgentToolCallBatch } from "./agentToolCalls";
import { transactionWithWorkspaceScopeReportingContentWrites } from "./contentWrites";

type ActorWorkspace = Readonly<{ userId: string; workspaceId: string }>;
type AdditionFact = Readonly<{
  user_id: string;
  subject_user_id: string;
  workspace_id: string | null;
  origin: string;
  trust_level: string;
  identity_state: string;
  platform: string | null;
  occurred_at: Date;
  server_received_at: Date;
  event_properties: Readonly<{ demo_status: string }>;
}>;

const offlineCreatedAt = "2026-01-01T10:00:00.000Z";
const legacyMetadata: CardMetadata = { version: 1, source: null };
const addedMetadata: CardMetadata = { ...legacyMetadata, creationKind: "user_added" };

function ownerPool(): pg.Pool {
  const connectionString = process.env.TEST_DATABASE_ADMIN_URL;
  assert.ok(connectionString, "Expected the disposable PostgreSQL integration database");
  return new pg.Pool({ connectionString });
}

function snapshot(metadata: CardMetadata): CardSnapshotInput {
  return {
    cardId: randomUUID(),
    frontText: "An offline question",
    backText: "An offline answer",
    cardType: "basic",
    tags: ["demo"],
    metadata,
    createdAt: offlineCreatedAt,
    dueAt: null,
    reps: 0,
    lapses: 0,
    fsrsCardState: "new",
    fsrsStepIndex: null,
    fsrsStability: null,
    fsrsDifficulty: null,
    fsrsLastReviewedAt: null,
    fsrsScheduledDays: null,
    deletedAt: null,
  };
}

function push(
  scope: ActorWorkspace,
  installationId: string,
  cards: ReadonlyArray<CardSnapshotInput>,
  marker: Readonly<{ isAutomation?: true; isTestDistribution?: true }>,
): ReturnType<typeof processSyncPush> {
  return processSyncPush(scope.workspaceId, scope.userId, parseSyncPushInput({
    installationId,
    platform: "ios",
    appVersion: "1.43.0",
    ...marker,
    operations: cards.map((card) => ({
      operationId: randomUUID(),
      entityId: card.cardId,
      clientUpdatedAt: new Date().toISOString(),
      entityType: "card",
      action: "upsert",
      payload: card,
    })),
  }));
}

async function facts(owner: pg.Pool, cardId: string): Promise<ReadonlyArray<AdditionFact>> {
  const result = await owner.query<AdditionFact>(
    `SELECT user_id, subject_user_id, workspace_id, origin, trust_level, identity_state, platform,
       occurred_at, server_received_at, event_properties
     FROM analytics.product_events
     WHERE event_name = 'card_addition_committed'
       AND event_id = analytics.derive_server_event_id('card_addition_committed', ARRAY[$1::text])`,
    [cardId],
  );
  return result.rows;
}

async function fact(owner: pg.Pool, cardId: string): Promise<AdditionFact> {
  const rows = await facts(owner, cardId);
  assert.equal(rows.length, 1);
  return rows[0]!;
}

test("committed card facts preserve offline time, origin and first-write provenance", async () => {
  const owner = ownerPool();
  try {
    const account = await ensureCognitoUserProfile(randomUUID(), null);
    assert.ok(account.selectedWorkspaceId);
    const scope = { userId: account.userId, workspaceId: account.selectedWorkspaceId };
    const installationId = randomUUID();
    const authored = snapshot(addedMetadata);
    const legacy = snapshot(legacyMetadata);
    const demo = {
      ...snapshot({
        ...addedMetadata,
        onboardingDemo: {
          version: 1, frontText: "The original prompt", backText: "The original answer",
          cardType: "basic", tags: ["demo"],
        },
      }),
      deletedAt: offlineCreatedAt,
    };
    const futureTombstone = {
      ...snapshot(addedMetadata),
      createdAt: "2099-01-01T10:00:00.000Z",
      deletedAt: "2099-01-01T10:01:00.000Z",
    };
    await push(scope, installationId, [authored, legacy, demo, futureTombstone], {});
    const authoredFact = await fact(owner, authored.cardId);
    assert.equal(authoredFact.user_id, scope.userId);
    assert.equal(authoredFact.subject_user_id, scope.userId);
    assert.equal(authoredFact.workspace_id, scope.workspaceId);
    assert.equal(authoredFact.origin, "server");
    assert.equal(authoredFact.trust_level, "server_derived");
    assert.equal(authoredFact.platform, "ios");
    assert.deepEqual(authoredFact.event_properties, { demo_status: "non_demo" });
    assert.equal(authoredFact.occurred_at.toISOString(), offlineCreatedAt);
    assert.ok(authoredFact.server_received_at > authoredFact.occurred_at);
    assert.deepEqual((await fact(owner, legacy.cardId)).event_properties, { demo_status: "unknown" });
    assert.deepEqual((await fact(owner, demo.cardId)).event_properties, { demo_status: "demo" });
    const futureFact = await fact(owner, futureTombstone.cardId);
    assert.equal(futureFact.occurred_at.getTime(), futureFact.server_received_at.getTime());
    assert.deepEqual(futureFact.event_properties, { demo_status: "non_demo" });

    await push(scope, installationId, [
      { ...authored, metadata: legacyMetadata, backText: "Edited", deletedAt: new Date().toISOString() },
      { ...legacy, metadata: addedMetadata, backText: "Edited legacy copy" },
    ], {});
    assert.deepEqual(await fact(owner, authored.cardId), authoredFact);
    const edited = await owner.query(
      "SELECT card_id, metadata->>'creationKind' AS kind FROM content.cards WHERE card_id = ANY($1::uuid[])",
      [[authored.cardId, legacy.cardId]],
    );
    assert.deepEqual(new Map(edited.rows.map((row) => [row.card_id, row.kind])), new Map([
      [authored.cardId, "user_added"], [legacy.cardId, null],
    ]));

    const automationCard = snapshot(addedMetadata);
    const testBuildCard = snapshot(addedMetadata);
    await push(scope, randomUUID(), [automationCard], { isAutomation: true });
    await push(scope, randomUUID(), [testBuildCard], { isTestDistribution: true });
    assert.deepEqual(await facts(owner, automationCard.cardId), []);
    assert.deepEqual(await facts(owner, testBuildCard.cardId), []);

    const replicaId = await ensureWorkspaceReplica({
      ...scope, installationId, platform: "ios", appVersion: "1.43.0",
      osName: null, deviceType: null, isAutomation: false, isTestDistribution: false,
    });
    const mutation = {
      clientUpdatedAt: offlineCreatedAt,
      lastModifiedByReplicaId: replicaId,
      lastOperationId: randomUUID(),
    };
    const oldWriterCard = snapshot(addedMetadata);
    await transactionWithWorkspaceScope(scope, async (executor) => {
      await upsertCardSnapshotInExecutor(executor, scope.workspaceId, oldWriterCard, mutation);
    });
    assert.equal((await owner.query("SELECT 1 FROM content.cards WHERE card_id = $1", [oldWriterCard.cardId])).rowCount, 1);
    assert.deepEqual(await facts(owner, oldWriterCard.cardId), []);

    const rolledBack = snapshot(addedMetadata);
    const rollback = new Error("Roll back the product save");
    await assert.rejects(transactionWithWorkspaceScopeReportingContentWrites(scope, async (executor) => {
      await upsertCardSnapshotInExecutor(executor, scope.workspaceId, rolledBack, mutation);
      const { rowCount } = await executor.query(
        "SELECT 1 FROM analytics.product_events WHERE event_id = analytics.derive_server_event_id('card_addition_committed', ARRAY[$1::text])",
        [rolledBack.cardId],
      );
      assert.equal(rowCount, 1);
      throw rollback;
    }), rollback);
    assert.deepEqual(await facts(owner, rolledBack.cardId), []);
    assert.equal((await owner.query("SELECT 1 FROM content.cards WHERE card_id = $1", [rolledBack.cardId])).rowCount, 0);

    const agentReplicaId = await ensureAgentSyncReplica(scope.workspaceId, scope.userId, randomUUID());
    const chatReplicaId = await ensureSystemWorkspaceReplica({
      ...scope, actorKind: "ai_chat", actorKey: randomUUID(), platform: "web", appVersion: null, signal: null,
    });
    for (const [serverReplicaId, device, platform] of [
      [agentReplicaId, null, "agent"],
      [chatReplicaId, null, null],
      [chatReplicaId, { platform: "android", osName: "android", deviceType: "phone" }, "android"],
    ] as const) {
      const [serverCard] = await createCards(scope.userId, scope.workspaceId, [{
        input: legacy,
        metadata: { ...mutation, lastModifiedByReplicaId: serverReplicaId, lastOperationId: randomUUID() },
      }], device);
      assert.ok(serverCard);
      const event = await fact(owner, serverCard.cardId);
      assert.deepEqual(event.event_properties, { demo_status: "non_demo" });
      assert.equal(event.occurred_at.getTime(), event.server_received_at.getTime());
      assert.equal(event.platform, platform);
    }

    const cardsJson = parseWorkspacePackageCardsJsonV1({ formatVersion: 1, cards: [demo] });
    const plan = planWorkspacePackageImport({
      cardsJson,
      options: { addImportTag: false, importTag: "import", removeTags: [], importedAt: offlineCreatedAt, importId: randomUUID() },
      mediaAssetIdsByPortablePath: new Map(),
    });
    const imported = await persistWorkspacePackageImportCards({
      ...scope, ...mutation, plannedCards: plan.cards, operationIdPrefix: randomUUID(),
    });
    assert.ok(imported.cards[0]);
    assert.equal(imported.cards[0].metadata.onboardingDemo, undefined);
    assert.equal(imported.cards[0].metadata.creationKind, undefined);
    const importedFact = await fact(owner, imported.cards[0].cardId);
    assert.deepEqual(importedFact.event_properties, { demo_status: "non_demo" });
    assert.equal(importedFact.occurred_at.getTime(), importedFact.server_received_at.getTime());

    const nextAccount = await ensureCognitoUserProfile(randomUUID(), null);
    assert.ok(nextAccount.selectedWorkspaceId);
    for (const markers of [
      { isAutomation: true, isTestDistribution: false },
      { isAutomation: false, isTestDistribution: true },
    ]) {
      const installation = {
        installationId: randomUUID(), platform: "ios", appVersion: "1.43.0", osName: null, deviceType: null,
      } as const;
      const previousReplicaId = await ensureWorkspaceReplica({ ...scope, ...installation, ...markers });
      await ensureWorkspaceReplica({
        userId: nextAccount.userId, workspaceId: nextAccount.selectedWorkspaceId, ...installation,
        isAutomation: false, isTestDistribution: false,
      });
      const beforeImport = await transactionWithWorkspaceScope(scope, async (executor) => executor.query(
        "SELECT 1 FROM sync.installations WHERE installation_id = $1", [installation.installationId],
      ));
      assert.equal(beforeImport.rowCount, 0);
      const excludedImport = await persistWorkspacePackageImportCards({
        ...scope, ...mutation, lastModifiedByReplicaId: previousReplicaId,
        plannedCards: plan.cards, operationIdPrefix: randomUUID(),
      });
      assert.ok(excludedImport.cards[0]);
      assert.deepEqual(await facts(owner, excludedImport.cards[0].cardId), []);
    }

    const remote = await createWorkspaceForUser(scope.userId, "First cloud link");
    const bootstrapCard = snapshot(addedMetadata);
    const bootstrap = await processSyncBootstrap(remote.workspaceId, scope.userId, parseSyncBootstrapInput({
      mode: "push", platform: "ios", installationId,
      entries: [{
        entityType: "card", entityId: bootstrapCard.cardId, action: "upsert",
        payload: {
          ...bootstrapCard, clientUpdatedAt: offlineCreatedAt, updatedAt: offlineCreatedAt, lastOperationId: randomUUID(),
        },
      }],
    }));
    assert.equal(bootstrap.mode, "push");
    const bootstrapFact = await fact(owner, bootstrapCard.cardId);
    assert.deepEqual(bootstrapFact.event_properties, { demo_status: "non_demo" });
    assert.equal(bootstrapFact.occurred_at.toISOString(), offlineCreatedAt);
  } finally {
    await owner.end();
  }
});

test("guest replay keeps the original save, and account erasure anonymizes it", async () => {
  const owner = ownerPool();
  try {
    const guest = await createGuestSession("ios", null);
    const subject = randomUUID();
    const account = await ensureCognitoUserProfile(subject, null);
    assert.ok(account.selectedWorkspaceId);
    const installationId = randomUUID();
    const saved = snapshot(addedMetadata);
    await push(guest, installationId, [saved], {});
    const guestFact = await fact(owner, saved.cardId);
    assert.equal(guestFact.user_id, guest.userId);
    assert.equal(guestFact.workspace_id, guest.workspaceId);

    const preMigrationCardId = randomUUID();
    await owner.query(
      `INSERT INTO content.cards (card_id, workspace_id, front_text, back_text, metadata, tags,
         created_at, client_updated_at, last_modified_by_replica_id, last_operation_id)
       SELECT $2, workspace_id, front_text, back_text, metadata, tags,
         created_at, client_updated_at, last_modified_by_replica_id, $3
       FROM content.cards WHERE card_id = $1`,
      [saved.cardId, preMigrationCardId, randomUUID()],
    );
    assert.deepEqual(await facts(owner, preMigrationCardId), []);

    const selection = { type: "existing", workspaceId: account.selectedWorkspaceId } as const;
    const capabilities = {
      guestWorkspaceSyncedAndOutboxDrained: true,
      requiresGuestWorkspaceSyncedAndOutboxDrained: true,
      supportsDroppedEntities: true,
    } as const;
    await completeGuestUpgrade(guest.guestToken, subject, selection, capabilities);
    const replay = await completeGuestUpgrade(guest.guestToken, subject, selection, capabilities);
    assert.equal(replay.outcome, "idempotent_replay");
    assert.equal((await owner.query(
      "SELECT card_id FROM content.cards WHERE workspace_id = $1 AND card_id = ANY($2::uuid[])",
      [account.selectedWorkspaceId, [saved.cardId, preMigrationCardId]],
    )).rowCount, 2);
    assert.deepEqual(await fact(owner, saved.cardId), guestFact);
    assert.deepEqual(await facts(owner, preMigrationCardId), []);

    await deleteAccountForAuthenticatedUser({
      authSubjectUserId: subject,
      cognitoUsername: subject,
      email: null,
      confirmationText: deleteAccountConfirmationText,
    }, {
      unsafeTransaction,
      deleteCognitoUser: async (deletedSubject) => assert.equal(deletedSubject, subject),
      isConfiguredDemoEmail: () => false,
    });
    const removed = await fact(owner, saved.cardId);
    assert.equal(removed.identity_state, "anonymized");
    assert.equal(removed.workspace_id, null);
    assert.notEqual(removed.user_id, guest.userId);
    assert.notEqual(removed.user_id, account.userId);
    assert.equal(removed.user_id, removed.subject_user_id);
    assert.deepEqual(removed.event_properties, { demo_status: "non_demo" });
  } finally {
    await owner.end();
  }
});

type ToolActor = ActorWorkspace & Readonly<{ connectionId: string }>;

function insertToolCard(
  actor: ToolActor,
  transportRequestId: string,
): Promise<Readonly<{ requestId: string; cardId: string }>> {
  return runWithAgentToolCall({
    ...actor, workspaceId: null, transportRequestId,
    surface: "mcp", plugin: "portable", client: "unknown", tool: "sql_execute",
  }, async (requestId) => {
    const { data } = await runSqlExecute(
      { ...actor, selectedWorkspaceId: actor.workspaceId, surface: "mcp" },
      "INSERT INTO cards (front_text, back_text) VALUES ('Question?', 'Private answer') RETURNING card_id",
      createAgentEnvelopeResultMeasure("https://api.nibomo.com/v1/agent/sql/execute"),
    );
    assert.equal(data.statementType, "insert");
    const cardId = data.rows[0]?.card_id;
    assert.ok(typeof cardId === "string");
    return { result: { requestId, cardId }, outcome: "success" };
  });
}

test("concurrent tools attribute only their committed cards and reviews, then erase the links", async () => {
  const owner = ownerPool();
  try {
    const { userId, selectedWorkspaceId: workspaceId } = await ensureCognitoUserProfile(randomUUID(), null);
    assert.ok(workspaceId);
    const actor = { userId, workspaceId, connectionId: randomUUID() };
    const transportRequestId = randomUUID();
    const input = {
      ...actor, transportRequestId, surface: "mcp", plugin: "portable", client: "unknown", tool: "sql_execute",
    } as const;
    const insert = () => insertToolCard(actor, transportRequestId);
    const cards = await runWithAgentToolCallBatch(Date.now() + 27_000, () => Promise.all([insert(), insert()]));
    assert.notEqual(cards[0].requestId, cards[1].requestId);
    const review = {
      cardId: cards[0].cardId, rating: "Good", reviewId: randomUUID(), reviewedTimeZone: "UTC",
    } as const;
    const submit = () => runWithAgentToolCall(
      { ...actor, surface: "agent_rest", client: "unknown", tool: "submit_review" },
      async (requestId) => {
        await submitAgentReview(actor, review, resolveAgentConnectionReviewReplica, null);
        return { result: requestId, outcome: "success" };
      },
    );
    const reviewCallId = await submit();
    await assert.rejects(submit(), { code: "REVIEW_EVENT_CONFLICT" });

    const calls = await owner.query<{
      request_id: string;
      event_properties: ProductAnalyticsEventProperties;
      event_id: string | null;
      event_name: string | null;
    }>(
      `SELECT tool.request_id, tool.event_properties, effect.event_id, effect.event_name
       FROM analytics.product_events_resolved tool
       LEFT JOIN analytics.product_events_resolved effect ON effect.request_id = tool.request_id
         AND effect.event_name IN ('card_created', 'review_answered')
       WHERE tool.user_id = $1 AND tool.workspace_id = $2 AND tool.platform = 'agent'
         AND tool.event_name IN ('mcp_tool_called', 'agent_tool_called')`,
      [userId, workspaceId],
    );
    assert.equal(calls.rowCount, 4);
    for (const { requestId, cardId } of cards) {
      const row = calls.rows.find((entry) => entry.request_id === requestId);
      assert.equal(row?.event_name, "card_created");
      const id = await owner.query<{ id: string }>(
        "SELECT analytics.derive_server_event_id('card_created', ARRAY[$1::text]) AS id",
        [cardId],
      );
      assert.equal(row.event_id, id.rows[0].id);
      assert.ok(Number.isInteger(row.event_properties.duration_ms));
      assert.deepEqual(row.event_properties, {
        surface: "mcp", client: "unknown", tool: "sql_execute", outcome: "success", plugin: "portable",
        transport_request_id: transportRequestId, connection_id: actor.connectionId,
        sql_operation: "insert", sql_resource: "cards", row_count: 1, duration_ms: row.event_properties.duration_ms,
      });
    }
    assert.equal(calls.rows.find((row) => row.request_id === reviewCallId)?.event_name, "review_answered");
    const retry = calls.rows.find((row) => row.event_properties.outcome === "error");
    assert.equal(retry?.event_properties.error_code, "REVIEW_EVENT_CONFLICT");
    assert.equal(retry.event_id, null);

    const backfillId = randomUUID();
    const overlap = createAgentToolBackfillRow({
      ...input, requestId: cards[0].requestId, sourceEventId: randomUUID(), backfillId,
      outcome: "success", occurredAt: new Date(), durationMs: null,
    });
    assert.equal(await insertProductAnalyticsEvents([overlap]), 0);
    const historical = createAgentToolBackfillRow({
      userId, workspaceId, surface: "ai_chat", tool: "sql_query", client: "unknown", platform: null,
      outcome: "unknown", occurredAt: new Date(offlineCreatedAt), durationMs: null, requestId: null,
      sourceEventId: randomUUID(), backfillId,
    });
    assert.equal(await insertProductAnalyticsEvents([historical]), 1);
    assert.equal(await insertProductAnalyticsEvents([historical]), 0);

    const pseudonym = randomUUID();
    await transactionWithWorkspaceScope(actor, (executor) =>
      anonymizeProductAnalyticsInExecutor(executor, userId, pseudonym));
    const erased = await owner.query<{
      request_id: string | null;
      event_properties: ProductAnalyticsEventProperties;
      origin: string;
      occurred_at: Date;
      platform: string | null;
    }>(
      `SELECT request_id, event_properties, origin, occurred_at, platform FROM analytics.product_events
       WHERE user_id = $1 AND event_name IN ('mcp_tool_called', 'agent_tool_called', 'card_created', 'review_answered')`,
      [pseudonym],
    );
    assert.equal(erased.rows.filter((row) => row.event_properties.tool !== undefined).length, 5);
    for (const row of erased.rows) {
      assert.equal(row.request_id, null);
      assert.equal(row.event_properties.connection_id, undefined);
      assert.equal(row.event_properties.transport_request_id, undefined);
    }
    const backfill = erased.rows.find((row) => row.origin === "backfill");
    assert.equal(backfill?.occurred_at.toISOString(), offlineCreatedAt);
    assert.equal(backfill.platform, null);
  } finally {
    await owner.end();
  }
});

test("one transport stores all 100 concurrent guide calls with distinct invocation ids", async () => {
  const owner = ownerPool();
  try {
    const { userId } = await ensureCognitoUserProfile(randomUUID(), null);
    const input = {
      userId, workspaceId: null, surface: "mcp", tool: "get_guide", client: "unknown",
      connectionId: randomUUID(), transportRequestId: randomUUID(),
    } as const;
    const ids = await runWithAgentToolCallBatch(Date.now() + 27_000, () => Promise.all(Array.from({ length: 100 }, () =>
      runWithAgentToolCall(input, async (requestId) => ({ result: requestId, outcome: "success" })))));
    const facts = await owner.query<{ request_id: string }>(
      `SELECT request_id FROM analytics.product_events
       WHERE user_id = $1 AND event_name = 'mcp_tool_called'
         AND event_properties->>'transport_request_id' = $2 AND event_properties->>'outcome' = 'success'`,
      [userId, input.transportRequestId],
    );
    assert.equal(facts.rowCount, 100);
    assert.deepEqual(new Set(facts.rows.map((row) => row.request_id)), new Set(ids));
  } finally {
    await owner.end();
  }
});

test("in-flight account and guest tools cannot restore links after account erasure", async () => {
  const owner = ownerPool();
  try {
    const subject = randomUUID();
    const account = await ensureCognitoUserProfile(subject, null);
    const guest = await createGuestSession("ios", null);
    const { sessionId } = await authenticateGuestSession(guest.guestToken);
    const chat = {
      userId: guest.userId, workspaceId: guest.workspaceId, surface: "ai_chat", tool: "get_guide",
      platform: guest.platform, guestSessionId: sessionId, client: "unknown",
    } as const;
    const first = await runWithAgentToolCall(chat, async (requestId) => ({ result: requestId, outcome: "success" }));
    const firstFact = await owner.query<{ event_id: string }>(
      "SELECT event_id FROM analytics.product_events WHERE request_id = $1 AND guest_session_id = $2",
      [first, sessionId],
    );
    assert.equal(firstFact.rowCount, 1);
    const input = {
      userId: account.userId, workspaceId: account.selectedWorkspaceId, surface: "mcp", tool: "get_guide",
      connectionId: randomUUID(), transportRequestId: randomUUID(), client: "unknown",
    } as const;
    const result = await runWithAgentToolCall(input, async (accountId) => {
      const guestId = await runWithAgentToolCallBatch(null, () => runWithAgentToolCall(chat, async (requestId) => {
        await linkGuestAnalyticsIdentity(guest.guestToken, subject);
        await deleteAccountForAuthenticatedUser({
          authSubjectUserId: subject, cognitoUsername: subject, email: null, confirmationText: deleteAccountConfirmationText,
        }, {
          unsafeTransaction,
          deleteCognitoUser: async (deletedSubject) => assert.equal(deletedSubject, subject),
          isConfiguredDemoEmail: () => false,
        });
        return { result: requestId, outcome: "success" };
      }));
      return { result: [accountId, guestId], outcome: "success" };
    });
    assert.equal((await owner.query("SELECT 1 FROM org.user_settings WHERE user_id = $1", [guest.userId])).rowCount, 1);
    const remaining = await owner.query(
      `SELECT 1 FROM analytics.product_events
       WHERE event_name IN ('mcp_tool_called', 'agent_tool_called')
         AND (user_id = ANY($1::uuid[]) OR request_id = ANY($2::text[]) OR guest_session_id = $3
           OR event_properties->>'connection_id' = $4 OR event_properties->>'transport_request_id' = $5)`,
      [[account.userId, guest.userId], result, sessionId, input.connectionId, input.transportRequestId],
    );
    assert.equal(remaining.rowCount, 0);
    const erased = await owner.query(
      `SELECT 1 FROM analytics.product_events guest JOIN analytics.product_events deletion USING (user_id)
       WHERE guest.event_id = $1 AND guest.identity_state = 'anonymized' AND guest.request_id IS NULL
         AND deletion.event_name = 'account_deleted' AND deletion.identity_state = 'anonymized'`,
      [firstFact.rows[0].event_id],
    );
    assert.equal(erased.rowCount, 1);
  } finally {
    await owner.end();
  }
});

test("a slow sibling leaves the fast card effect and both transport outcomes linked", async () => {
  const owner = ownerPool();
  try {
    const { userId, selectedWorkspaceId: workspaceId } = await ensureCognitoUserProfile(randomUUID(), null);
    assert.ok(workspaceId);
    const actor = { userId, workspaceId, connectionId: randomUUID() };
    const transportRequestId = randomUUID();
    const [card, queryId] = await runWithAgentToolCallBatch(Date.now() + 27_000, async () => {
      const insert = insertToolCard(actor, transportRequestId);
      const query = runWithAgentToolCall({
        ...actor, transportRequestId, surface: "mcp", client: "unknown", tool: "sql_query",
      }, async (requestId) => {
        const inserted = await insert;
        await owner.query("SELECT pg_sleep(4.25)");
        const { data } = await runSqlQuery(
          { ...actor, selectedWorkspaceId: workspaceId, surface: "mcp" },
          "SELECT card_id FROM cards LIMIT 1",
          createAgentEnvelopeResultMeasure("https://api.nibomo.com/v1/agent/sql/query"),
        );
        assert.equal(data.statementType, "select");
        assert.equal(data.rows[0]?.card_id, inserted.cardId);
        return { result: requestId, outcome: "success" };
      });
      return Promise.all([insert, query]);
    });
    const facts = await owner.query<{ request_id: string; event_name: string }>(
      `SELECT request_id, event_name FROM analytics.product_events
       WHERE user_id = $1 AND request_id = ANY($2::text[])
         AND (event_name = 'card_created' OR (event_name = 'mcp_tool_called'
           AND event_properties->>'outcome' = 'success' AND event_properties->>'transport_request_id' = $3))`,
      [userId, [card.requestId, queryId], transportRequestId],
    );
    assert.deepEqual(new Set(facts.rows), new Set([
      { request_id: card.requestId, event_name: "card_created" },
      { request_id: card.requestId, event_name: "mcp_tool_called" },
      { request_id: queryId, event_name: "mcp_tool_called" },
    ]));
  } finally {
    await owner.end();
  }
});

test("late media and card results preserve the transport response margin", async () => {
  const owner = ownerPool();
  const blocker = await owner.connect();
  try {
    const { userId, selectedWorkspaceId: workspaceId } = await ensureCognitoUserProfile(randomUUID(), null);
    assert.ok(workspaceId);
    const actor = { userId, workspaceId, connectionId: randomUUID() };
    const transportRequestId = randomUUID();
    await blocker.query("BEGIN");
    await blocker.query("SELECT auth.lock_account_lifecycle($1)", [userId]);
    const deadlineAtMs = Date.now() + 4_500;
    const [card, mediaId] = await runWithAgentToolCallBatch(deadlineAtMs, async () => {
      const mediaId = await runWithAgentToolCall({
        ...actor, transportRequestId, surface: "mcp", client: "unknown", tool: "upload_media",
      }, async (requestId) => {
        await owner.query("SELECT pg_sleep(3)");
        return { result: requestId, outcome: "success" };
      });
      const card = await insertToolCard(actor, transportRequestId);
      return [card, mediaId] as const;
    });
    assert.ok(Date.now() < deadlineAtMs);
    assert.equal((await owner.query("SELECT 1 FROM content.cards WHERE card_id = $1", [card.cardId])).rowCount, 1);
    assert.equal((await owner.query("SELECT 1 FROM analytics.product_events WHERE request_id = ANY($1::text[])",
      [[card.requestId, mediaId]])).rowCount, 0);
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
    await owner.end();
  }
});

test("blocked effect writes spend the same budget as the final transport flush", async () => {
  const owner = ownerPool();
  const blocker = await owner.connect();
  try {
    const { userId, selectedWorkspaceId: workspaceId } = await ensureCognitoUserProfile(randomUUID(), null);
    assert.ok(workspaceId);
    const actor = { userId, workspaceId, connectionId: randomUUID() };
    const transportRequestId = randomUUID();
    const insert = () => insertToolCard(actor, transportRequestId);
    const cards = await runWithAgentToolCallBatch(Date.now() + 27_000, async () => {
      await blocker.query("BEGIN");
      try {
        await blocker.query("SELECT auth.lock_account_lifecycle($1)", [userId]);
        // A fresh clock for the flush would store both events as soon as the lock is released.
        return await Promise.all([insert(), insert()]);
      } finally {
        await blocker.query("ROLLBACK");
      }
    });
    assert.equal((await owner.query("SELECT 1 FROM content.cards WHERE card_id = ANY($1::uuid[])",
      [cards.map((card) => card.cardId)])).rowCount, 2);
    assert.equal((await owner.query("SELECT 1 FROM analytics.product_events WHERE request_id = ANY($1::text[])",
      [cards.map((card) => card.requestId)])).rowCount, 0);
  } finally {
    blocker.release();
    await owner.end();
  }
});
