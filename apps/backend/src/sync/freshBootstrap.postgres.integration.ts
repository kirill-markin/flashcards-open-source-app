import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Hono } from "hono";
import pg from "pg";
import { nextReviewCardInExecutor } from "../agent/reviews";
import { createCardInExecutor } from "../cards";
import { transactionWithWorkspaceScope, type WorkspaceDatabaseScope } from "../database";
import { createSyncRoutes } from "../routes/sync";
import type { AppEnv } from "../server/app";
import type { RequestContext } from "../server/requestContext";
import { withPostgresIntegrationFixture, type PostgresIntegrationFixture } from "../testSupport/postgresIntegration";
import { parseSyncBootstrapInput, parseSyncPullInput, parseSyncPushInput } from "./contracts/input";
import { ensureSystemWorkspaceReplica } from "./identity/replica";
import {
  clearReviewDeferralsInExecutor,
  reviewDeferralInvalidationCtes,
  upsertReviewDeferralInExecutor,
  type ReviewDeferralMutation,
  type ReviewDeferralUpsert,
} from "./reviewDeferrals";
import { encodeBootstrapCursor, processSyncBootstrap } from "./replication/bootstrap";
import { processSyncPull } from "./replication/hotPull";
import { processSyncPush } from "./replication/push";
import { insertSyncChange, lockWorkspaceSyncMetadataForHotChangesInExecutor } from "./replication/changes";

const localUserId = "local";
const localWorkspaceId = "35274129-ef97-d366-954c-955b4bb0fbf0";

type LocalWorkspaceRow = Readonly<{
  role: string;
  selected_workspace_id: string;
  user_id: string;
  workspace_id: string;
}>;

type BootstrapReplicaRow = Readonly<{
  installation_id: string;
  platform: string;
  user_id: string;
  workspace_id: string;
}>;

function requireOwnerDatabaseUrl(): string {
  const databaseUrl = process.env.TEST_DATABASE_ADMIN_URL?.trim();
  if (databaseUrl === undefined || databaseUrl === "") {
    throw new Error(
      "TEST_DATABASE_ADMIN_URL is required for the fresh PostgreSQL bootstrap integration test.",
    );
  }

  return databaseUrl;
}

function createLocalRequestContext(): RequestContext {
  return {
    userId: localUserId,
    subjectUserId: localUserId,
    selectedWorkspaceId: localWorkspaceId,
    email: null,
    locale: "en",
    userSettingsCreatedAt: "2026-01-01T00:00:00.000Z",
    preferences: {
      accentColor: "#FF6719",
      accentTextColor: "automatic",
      theme: "dark",
      followSystemAppearance: false,
      reviewReactionAnimationsEnabled: true,
      aiChatSuggestionsEnabled: true,
      firstReviewOnboardingCompleted: false,
      firstCardAdditionOnboardingCompleted: false,
      firstCardAdditionOnboardingResetAt: null,
      analyticsConsent: null,
      productAnalyticsEnabled: null,
    },
    transport: "bearer",
    connectionId: null,
    guestSessionId: null,
    guestPlatform: null,
  };
}

function createFreshBootstrapApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (context, next) => {
    context.set("requestId", randomUUID());
    context.set("clientAppVersion", null);
    context.set("clientPlatform", null);
    await next();
  });
  app.route("/", createSyncRoutes({
    allowedOrigins: [],
    loadRequestContextFromRequestFn: async () => ({
      requestAuthInputs: {
        authorizationHeader: undefined,
        sessionToken: undefined,
        csrfTokenHeader: undefined,
        originHeader: undefined,
        refererHeader: undefined,
        secFetchSiteHeader: undefined,
      },
      requestContext: createLocalRequestContext(),
    }),
  }));
  return app;
}

test("a fresh PostgreSQL database bootstraps the migration-0018 local workspace", async () => {
  const ownerPool = new pg.Pool({
    connectionString: requireOwnerDatabaseUrl(),
    application_name: "fresh-bootstrap-integration-owner",
  });
  const installationId = randomUUID();

  try {
    const localWorkspace = await ownerPool.query<LocalWorkspaceRow>(
      `SELECT
         user_settings.user_id,
         user_settings.workspace_id::text AS selected_workspace_id,
         workspaces.workspace_id::text AS workspace_id,
         memberships.role
       FROM org.user_settings AS user_settings
       INNER JOIN org.workspaces AS workspaces
         ON workspaces.workspace_id = user_settings.workspace_id
       INNER JOIN org.workspace_memberships AS memberships
         ON memberships.workspace_id = workspaces.workspace_id
        AND memberships.user_id = user_settings.user_id
       WHERE user_settings.user_id = $1`,
      [localUserId],
    );
    assert.deepEqual(localWorkspace.rows, [{
      user_id: localUserId,
      selected_workspace_id: localWorkspaceId,
      workspace_id: localWorkspaceId,
      role: "owner",
    }]);

    const response = await createFreshBootstrapApp().request(
      `http://localhost/workspaces/${localWorkspaceId}/sync/bootstrap`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          mode: "pull",
          installationId,
          platform: "web",
          cursor: null,
          limit: 2,
        }),
      },
    );
    const responseBody = await response.text();
    assert.equal(response.status, 200, responseBody);
    const bootstrap = JSON.parse(responseBody);
    assert.equal(bootstrap.observedHotChangeId, bootstrap.bootstrapHotChangeId);
    const emptyPush = await processSyncBootstrap(localWorkspaceId, localUserId, parseSyncBootstrapInput({
      mode: "push", installationId, platform: "web", entries: [],
    }));
    assert.deepEqual(emptyPush, { mode: "push", appliedEntriesCount: 0, bootstrapHotChangeId: bootstrap.bootstrapHotChangeId });

    const replica = await ownerPool.query<BootstrapReplicaRow>(
      `SELECT
         installation_id::text AS installation_id,
         platform,
         user_id,
         workspace_id::text AS workspace_id
       FROM sync.workspace_replicas
       WHERE workspace_id = $1
         AND installation_id = $2`,
      [localWorkspaceId, installationId],
    );
    assert.deepEqual(replica.rows, [{
      installation_id: installationId,
      platform: "web",
      user_id: localUserId,
      workspace_id: localWorkspaceId,
    }]);
  } finally {
    await ownerPool.end();
  }
});

test("a paged PostgreSQL bootstrap observes later card writes without changing its initial cursor", async () => {
  await withPostgresIntegrationFixture(async ({ workspaceId, userId, cardId, createdAt }) => {
    const reader = { installationId: randomUUID(), platform: "web" as const, isAutomation: true };
    const writer = { ...reader, installationId: randomUUID() };
    async function pushCard(status: "active" | "suspended", clientUpdatedAt: string) {
      const result = await processSyncPush(workspaceId, userId, parseSyncPushInput({
        ...writer,
        operations: [{
          operationId: randomUUID(),
          entityType: "card",
          entityId: cardId,
          action: "upsert",
          clientUpdatedAt,
          payload: {
            cardId, frontText: "Question", backText: "Answer", tags: [], cardType: "basic", status,
            createdAt, dueAt: null, reps: 0, lapses: 0, fsrsCardState: "new", fsrsStepIndex: null,
            fsrsStability: null, fsrsDifficulty: null, fsrsLastReviewedAt: null, fsrsScheduledDays: null,
            deletedAt: null,
          },
        }],
      }));
      assert.equal(result.operations[0]?.status, "applied");
      const changeId = result.operations[0]?.resultingHotChangeId;
      assert.ok(changeId != null);
      return changeId;
    }

    async function bootstrap(cursor: string | null) {
      const result = await processSyncBootstrap(workspaceId, userId, { ...reader, mode: "pull", cursor, limit: 1 });
      assert.equal(result.mode, "pull");
      return result;
    }

    await pushCard("active", "2099-01-01T00:01:00.000Z");
    const first = await bootstrap(null);
    assert.equal(first.entries[0]?.entityType, "workspace_scheduler_settings");
    assert.equal(first.bootstrapHotChangeId, first.observedHotChangeId);
    assert.ok(first.nextCursor);

    const activeChangeId = await pushCard("active", "2099-01-01T00:02:00.000Z");
    const olderPull = await processSyncPull(workspaceId, userId, {
      ...reader, afterHotChangeId: first.bootstrapHotChangeId, limit: 10, includeMediaAssets: false,
    });
    const olderCard = olderPull.changes.find((change) => change.entityType === "card");
    assert.ok(olderCard?.entityType === "card");
    assert.equal(olderCard.changeId, activeChangeId);
    assert.equal(olderCard.payload.status, "active");
    assert.equal(olderPull.observedHotChangeId, activeChangeId);

    const suspendedChangeId = await pushCard("suspended", "2099-01-01T00:03:00.000Z");
    const second = await bootstrap(first.nextCursor);
    const suspendedCard = second.entries[0];
    assert.ok(suspendedCard?.entityType === "card");
    assert.equal(suspendedCard.payload.status, "suspended");
    assert.equal(second.bootstrapHotChangeId, first.bootstrapHotChangeId);
    assert.equal(second.observedHotChangeId, suspendedChangeId);
    assert.ok(second.observedHotChangeId > olderCard.changeId);

    const empty = await bootstrap(encodeBootstrapCursor({
      bootstrapHotChangeId: first.bootstrapHotChangeId, entityRank: 1, entityId: cardId,
    }));
    assert.deepEqual(empty.entries, []);
    assert.equal(empty.bootstrapHotChangeId, first.bootstrapHotChangeId);
    assert.equal(empty.observedHotChangeId, suspendedChangeId);
    assert.equal(empty.hasMore, false);
  });
});

test("hot pull reads bounded changes and canonical payloads from the same PostgreSQL snapshot", async () => {
  await withPostgresIntegrationFixture(async ({ workspaceId, userId, cardId, replicaId, ownerPool, createdAt }) => {
    const reader = { installationId: randomUUID(), platform: "web" as const, isAutomation: true };
    const writer = await ownerPool.connect();
    const changedAt = new Date(Date.parse(createdAt) + 1000).toISOString();
    async function insertChange(entityType: "card" | "workspace_scheduler_settings", entityId: string): Promise<number> {
      const hotLock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(writer, workspaceId);
      return insertSyncChange(writer, workspaceId, hotLock, entityType, entityId, "upsert", replicaId, randomUUID(), changedAt);
    }

    try {
      await writer.query("BEGIN");
      const activeChangeId = await insertChange("card", cardId);
      const settingsChangeId = await insertChange("workspace_scheduler_settings", workspaceId);
      await writer.query("COMMIT");

      await writer.query("BEGIN");
      // Share the fixture account's advisory lock with the pull so another suite's blocked read cannot release us.
      await writer.query("SELECT auth.assert_account_write_scope($1)", [userId]);
      await writer.query("LOCK TABLE content.cards IN ACCESS EXCLUSIVE MODE");
      const read = processSyncPull(workspaceId, userId, {
        ...reader, afterHotChangeId: activeChangeId - 1, limit: 1, includeMediaAssets: true,
      });
      const readCompletion = read.then(() => undefined, () => undefined);
      try {
        const deadline = Date.now() + 3000;
        let isReadingCard = false;
        while (!isReadingCard && Date.now() < deadline) {
          const { rows } = await writer.query<{ waiting: boolean }>(
            `SELECT EXISTS (
               SELECT 1 FROM pg_locks AS fixture
               JOIN pg_locks AS reader USING (locktype, database, classid, objid, objsubid)
               JOIN pg_locks AS cards ON cards.pid = reader.pid
               WHERE fixture.pid = pg_backend_pid() AND fixture.locktype = 'advisory'
                 AND reader.granted AND cards.relation = 'content.cards'::regclass
                 AND cards.mode = 'AccessShareLock' AND NOT cards.granted
             ) AS waiting`,
          );
          isReadingCard = rows[0]?.waiting === true;
          if (!isReadingCard) await delay(10);
        }
        assert.ok(isReadingCard, "The reader is projecting the first page while the concurrent card write is blocked");
        await writer.query("UPDATE content.cards SET status = 'suspended' WHERE workspace_id = $1 AND card_id = $2", [workspaceId, cardId]);
        const suspendedChangeId = await insertChange("card", cardId);
        await writer.query("COMMIT");

        const olderPage = await read;
        assert.equal(olderPage.hasMore, true);
        assert.equal(olderPage.changes.length, 1);
        assert.equal(olderPage.nextHotChangeId, activeChangeId);
        assert.equal(olderPage.observedHotChangeId, settingsChangeId);
        const [olderCard] = olderPage.changes;
        assert.ok(olderCard?.entityType === "card");
        assert.equal(olderCard.payload.status, "active");

        const followingPage = await processSyncPull(workspaceId, userId, {
          ...reader, afterHotChangeId: olderPage.nextHotChangeId, limit: 2, includeMediaAssets: true,
        });
        assert.equal(followingPage.nextHotChangeId, suspendedChangeId);
        assert.equal(followingPage.observedHotChangeId, suspendedChangeId);
        const suspendedCard = followingPage.changes.find((change) => change.entityType === "card");
        assert.ok(suspendedCard?.entityType === "card");
        assert.equal(suspendedCard.payload.status, "suspended");
      } finally {
        await writer.query("ROLLBACK");
        await readCompletion;
      }
    } finally {
      writer.release();
    }
  });
});

type DeferralWriter = WorkspaceDatabaseScope & Readonly<{ replicaId: string }>;

function laterTap(cardId: string): ReviewDeferralUpsert {
  return {
    entityId: cardId,
    operationId: randomUUID(),
    clientUpdatedAt: "2099-01-01T10:00:00.000Z",
    payload: { cardId, deferredUntil: "2099-01-01T12:00:00.000Z", fsrsLastReviewedAt: null, maintenanceRevision: 0 },
  };
}

function writeDeferral(writer: DeferralWriter, tap: ReviewDeferralUpsert): Promise<ReviewDeferralMutation> {
  return transactionWithWorkspaceScope(writer, async (executor) => {
    const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, writer.workspaceId);
    return upsertReviewDeferralInExecutor(executor, lock, writer.replicaId, tap);
  });
}

function clearDeferrals(writer: DeferralWriter, cardIds: ReadonlyArray<string>): Promise<number> {
  return transactionWithWorkspaceScope(writer, async (executor) => {
    const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, writer.workspaceId);
    return clearReviewDeferralsInExecutor(executor, lock, cardIds, {
      clientUpdatedAt: "2099-01-01T09:00:00.000Z", lastModifiedByReplicaId: writer.replicaId, lastOperationId: randomUUID(),
    });
  });
}

function newReader() {
  return { installationId: randomUUID(), platform: "web" as const, isAutomation: true, includeMediaAssets: true };
}

async function addMember(owner: PostgresIntegrationFixture, userId: string): Promise<DeferralWriter> {
  const { workspaceId } = owner;
  await owner.ownerPool.query("INSERT INTO org.workspace_memberships (user_id, workspace_id, role) VALUES ($1, $2, 'member')",
    [userId, workspaceId]);
  const replicaId = await ensureSystemWorkspaceReplica({
    workspaceId, userId, actorKind: "ai_chat", actorKey: randomUUID(), platform: "system", appVersion: null, signal: null,
  });
  return { workspaceId, userId, replicaId };
}

test("two members of one workspace pull only their own opaque deferrals, including after a clear", async () => {
  await withPostgresIntegrationFixture(async (owner) => {
    const { workspaceId, userId, cardId } = owner;
    await withPostgresIntegrationFixture(async (other) => {
      const member = await addMember(owner, other.userId);
      const reader = newReader();
      const memberReader = newReader();
      const tap = laterTap(cardId);
      assert.equal((await writeDeferral(owner, laterTap(other.cardId))).status, "rejected");
      assert.equal((await writeDeferral(owner, { ...tap, entityId: other.cardId })).status, "rejected");

      const first = await writeDeferral(owner, tap);
      assert.equal(first.status, "applied");
      assert.notEqual(first.deferralId, cardId);
      const empty = await processSyncBootstrap(workspaceId, member.userId, parseSyncBootstrapInput({
        ...memberReader, mode: "pull", cursor: null, limit: 1, includeReviewDeferrals: true, reviewDeferralsOnly: true,
      }));
      assert.equal(empty.mode, "pull");
      assert.equal(empty.reviewDeferralsIncluded, true);
      assert.deepEqual(empty.entries, []);
      assert.equal(empty.nextCursor, null);

      const second = await writeDeferral(member, laterTap(cardId));
      assert.equal(second.status, "applied");
      assert.notEqual(first.deferralId, second.deferralId);
      const legacy = await processSyncPull(workspaceId, userId, parseSyncPullInput({
        ...reader, afterHotChangeId: 0, limit: 1,
      }));
      assert.deepEqual(legacy, {
        changes: [], nextHotChangeId: second.resultingHotChangeId, observedHotChangeId: second.resultingHotChangeId,
        hasMore: false,
      });
      const legacyBootstrap = await processSyncBootstrap(workspaceId, userId, parseSyncBootstrapInput({
        ...reader, mode: "pull", cursor: null, limit: 10,
      }));
      assert.equal(legacyBootstrap.mode, "pull");
      assert.equal("reviewDeferralsIncluded" in legacyBootstrap, false);
      assert.deepEqual(legacyBootstrap.entries.map((entry) => entry.entityType), ["workspace_scheduler_settings", "card"]);

      const pull = await processSyncPull(workspaceId, userId, parseSyncPullInput({
        ...reader, afterHotChangeId: 0, limit: 1, includeReviewDeferrals: true,
      }));
      assert.equal(pull.reviewDeferralsIncluded, true);
      assert.equal(pull.hasMore, false);
      assert.equal(pull.nextHotChangeId, second.resultingHotChangeId);
      const [change] = pull.changes;
      assert.ok(change?.entityType === "review_deferral");
      const entry = {
        action: "upsert", entityType: "review_deferral", entityId: first.deferralId,
        payload: {
          ...tap.payload, workspaceId, deferralId: first.deferralId, deletedAt: null,
          clientUpdatedAt: tap.clientUpdatedAt, lastOperationId: tap.operationId,
          lastModifiedByReplicaId: owner.replicaId, updatedAt: change.payload.updatedAt,
        },
      };
      assert.deepEqual(pull.changes, [{ ...entry, changeId: first.resultingHotChangeId }]);
      const full = await processSyncBootstrap(workspaceId, userId, parseSyncBootstrapInput({
        ...reader, mode: "pull", cursor: null, limit: 10, includeReviewDeferrals: true,
      }));
      assert.equal(full.mode, "pull");
      assert.equal(full.reviewDeferralsIncluded, true);
      assert.deepEqual(full.entries, [...legacyBootstrap.entries, entry]);

      assert.equal(await clearDeferrals(owner, [cardId]), 1);
      assert.equal(await clearDeferrals(owner, [cardId]), 0);
      const cleared = await processSyncPull(workspaceId, userId, parseSyncPullInput({
        ...reader, afterHotChangeId: pull.nextHotChangeId, limit: 1, includeReviewDeferrals: true,
      }));
      const [tombstone] = cleared.changes;
      assert.ok(tombstone?.entityType === "review_deferral");
      assert.equal(tombstone.entityId, first.deferralId);
      assert.equal(tombstone.payload.deferredUntil, null);
      assert.ok(tombstone.payload.deletedAt);
      assert.ok(Date.parse(tombstone.payload.clientUpdatedAt) > Date.parse(tap.clientUpdatedAt));
      const otherPull = await processSyncPull(workspaceId, member.userId, parseSyncPullInput({
        ...memberReader, afterHotChangeId: 0, limit: 1, includeReviewDeferrals: true,
      }));
      assert.equal(otherPull.hasMore, false);
      assert.equal(otherPull.nextHotChangeId, tombstone.changeId);
      assert.deepEqual(otherPull.changes.map((item) => item.entityId), [second.deferralId]);
      const [otherHold] = otherPull.changes;
      assert.ok(otherHold?.entityType === "review_deferral");
      assert.equal(otherHold.payload.deletedAt, null);
      const hidden = await processSyncPull(workspaceId, member.userId, parseSyncPullInput({
        ...memberReader, afterHotChangeId: second.resultingHotChangeId, limit: 1, includeReviewDeferrals: true,
      }));
      assert.deepEqual(hidden, {
        changes: [], reviewDeferralsIncluded: true, hasMore: false,
        nextHotChangeId: tombstone.changeId, observedHotChangeId: tombstone.changeId,
      });
    });
  });
});

test("deferral winners use instant, replica and operation order, retain the key and publish once", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const { userId, workspaceId, cardId, ownerPool } = fixture;
    const secondReplica = await ensureSystemWorkspaceReplica({
      userId, workspaceId, actorKind: "ai_chat", actorKey: randomUUID(), platform: "system", appVersion: null, signal: null,
    });
    const [low, high] = [fixture.replicaId, secondReplica].sort().map((replicaId) => ({ userId, workspaceId, replicaId }));
    const [firstId, lastId] = [randomUUID(), randomUUID()].sort();
    const tap = { ...laterTap(cardId), operationId: lastId };
    const first = await writeDeferral(low, tap);
    assert.equal(first.status, "applied");
    const equalTime = { ...tap, operationId: firstId, clientUpdatedAt: "2099-01-01T10:00:00Z" };
    const second = await writeDeferral(high, equalTime);
    assert.equal(second.status, "applied");
    assert.equal(second.deferralId, first.deferralId);
    assert.equal((await writeDeferral(low, tap)).status, "ignored");
    const winner = await writeDeferral(high, tap);
    assert.equal(winner.status, "applied");
    assert.equal(winner.deferralId, first.deferralId);
    for (const losing of [equalTime, tap, { ...tap, clientUpdatedAt: "2099-01-01T09:59:59.999Z" }]) {
      assert.deepEqual(await writeDeferral(high, losing), { ...winner, status: "ignored" });
    }
    assert.equal((await writeDeferral(high, { ...tap, clientUpdatedAt: tap.payload.deferredUntil })).status, "rejected");
    assert.equal(await clearDeferrals(high, [cardId, cardId]), 1);
    assert.equal((await writeDeferral(high, tap)).status, "ignored");
    const restored = await writeDeferral(low, {
      ...tap, clientUpdatedAt: "2099-01-01T10:01:00Z", operationId: randomUUID(),
    });
    assert.equal(restored.status, "applied");
    assert.equal(restored.deferralId, first.deferralId);
    const changes = await ownerPool.query<{ entity_type: string; entity_id: string }>(
      "SELECT entity_type, entity_id FROM sync.hot_changes WHERE workspace_id = $1", [workspaceId],
    );
    assert.equal(changes.rowCount, 5);
    assert.ok(changes.rows.every((row) => row.entity_type === "review_deferral" && row.entity_id === first.deferralId));
    const page = await processSyncPull(workspaceId, userId, {
      ...newReader(), includeReviewDeferrals: true, afterHotChangeId: 0, limit: 1,
    });
    assert.equal(page.hasMore, false);
    assert.deepEqual(page.changes.map((item) => item.changeId), [restored.resultingHotChangeId]);
    assert.ok(page.changes[0]?.entityType === "review_deferral");
    assert.equal(page.changes[0].payload.deletedAt, null);
  });
});

test("an upgrade pages personal state at a pinned watermark and replays intervening ordinary and private changes", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const { userId, workspaceId, cardId, replicaId, createdAt } = fixture;
    const reader = newReader();
    const makeCard = () => transactionWithWorkspaceScope(fixture, (executor) => createCardInExecutor(
      executor, workspaceId, { frontText: "Question", backText: "Answer", tags: [] },
      { clientUpdatedAt: createdAt, lastModifiedByReplicaId: replicaId, lastOperationId: randomUUID() },
    ));
    const secondCard = await makeCard();
    const first = await writeDeferral(fixture, laterTap(cardId));
    const second = await writeDeferral(fixture, laterTap(secondCard.cardId));
    assert.equal(first.status, "applied");
    assert.equal(second.status, "applied");
    const legacy = await processSyncPull(workspaceId, userId, { ...reader, afterHotChangeId: 0, limit: 1 });
    assert.deepEqual(legacy.changes.map((item) => item.entityId), [secondCard.cardId]);
    assert.equal(legacy.nextHotChangeId, second.resultingHotChangeId);

    const waitingCard = await makeCard();
    const snapshotRequest = { ...reader, mode: "pull", limit: 1, reviewDeferralsOnly: true };
    assert.throws(() => parseSyncBootstrapInput({ ...snapshotRequest, cursor: null }), { code: "SYNC_INVALID_INPUT" });
    async function snapshot(cursor: string | null) {
      const result = await processSyncBootstrap(workspaceId, userId, parseSyncBootstrapInput({
        ...snapshotRequest, cursor, includeReviewDeferrals: true,
      }));
      assert.equal(result.mode, "pull");
      assert.equal(result.reviewDeferralsIncluded, true);
      assert.equal(result.entries.length, 1);
      const [entry] = result.entries;
      assert.ok(entry?.entityType === "review_deferral");
      return { result, entry };
    }
    const start = await snapshot(null);
    assert.ok(start.result.bootstrapHotChangeId > legacy.nextHotChangeId);
    assert.equal(start.result.hasMore, true);
    assert.ok(start.result.nextCursor);
    assert.equal(start.entry.payload.deletedAt, null);
    assert.equal(await clearDeferrals(fixture, [cardId, secondCard.cardId]), 2);
    const end = await snapshot(start.result.nextCursor);
    assert.equal(end.result.bootstrapHotChangeId, start.result.bootstrapHotChangeId);
    assert.ok(end.result.observedHotChangeId > start.result.bootstrapHotChangeId);
    assert.equal(end.result.hasMore, false);
    assert.equal(end.result.nextCursor, null);
    assert.ok(end.entry.payload.deletedAt);
    assert.deepEqual([start.entry.entityId, end.entry.entityId], [first.deferralId, second.deferralId].sort());

    const upgraded = { ...reader, includeReviewDeferrals: true };
    const pending = await processSyncPull(workspaceId, userId, {
      ...upgraded, afterHotChangeId: legacy.nextHotChangeId, limit: 1,
    });
    assert.deepEqual(pending.changes.map((item) => item.entityId), [waitingCard.cardId]);
    assert.equal(pending.hasMore, true);
    assert.equal(pending.nextHotChangeId, start.result.bootstrapHotChangeId);
    const catchUp = await processSyncPull(workspaceId, userId, {
      ...upgraded, afterHotChangeId: pending.nextHotChangeId, limit: 2,
    });
    assert.equal(catchUp.hasMore, false);
    assert.equal(catchUp.nextHotChangeId, end.result.observedHotChangeId);
    assert.deepEqual(catchUp.changes.map((item) => item.entityId).sort(), [start.entry.entityId, end.entry.entityId]);
    const fresh = await processSyncBootstrap(workspaceId, userId, { ...upgraded, mode: "pull", cursor: null, limit: 20 });
    assert.equal(fresh.mode, "pull");
    const freshDeferrals = fresh.entries.filter((item) => item.entityType === "review_deferral");
    assert.equal(freshDeferrals.length, 2);
    for (const { changeId, ...entry } of catchUp.changes) {
      assert.ok(changeId > start.result.bootstrapHotChangeId);
      assert.ok(entry.entityType === "review_deferral" && entry.payload.deletedAt !== null);
      assert.deepEqual(entry, freshDeferrals.find((item) => item.entityId === entry.entityId));
    }
  });
});

test("after a legacy reset, tag history or a matching personal hold can prove an older tap is valid", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const { userId, workspaceId, cardId, ownerPool } = fixture;
    const stale = laterTap(cardId);
    const current = { ...laterTap(cardId), payload: { ...stale.payload, maintenanceRevision: 1 } };
    await ownerPool.query(
      `UPDATE content.cards SET maintenance_revision = 1, maintenance_reset_at = now() - interval '1 minute'
       WHERE card_id = $1`, [cardId],
    );
    assert.equal((await writeDeferral(fixture, stale)).status, "rejected");
    assert.equal((await writeDeferral(fixture, current)).status, "applied");

    const removeTag = async () => {
      await ownerPool.query("UPDATE content.cards SET tags = '{tag}' WHERE card_id = $1", [cardId]);
      await ownerPool.query(
        `UPDATE content.cards SET maintenance_revision = maintenance_revision + 1, tags = '{}',
           maintenance_tag_removals = jsonb_build_object('tag', maintenance_revision + 1) WHERE card_id = $1`, [cardId],
      );
    };
    await removeTag();
    assert.equal((await writeDeferral(fixture, stale)).status, "rejected");
    const delayed = { ...current, operationId: randomUUID(), clientUpdatedAt: "2099-01-01T10:00:01Z" };
    const accepted = await writeDeferral(fixture, delayed);
    assert.equal(accepted.status, "applied");

    await removeTag();
    const renewed = {
      ...current, operationId: randomUUID(), clientUpdatedAt: "2099-01-01T10:00:02Z",
      payload: { ...current.payload, deferredUntil: "2099-01-01T13:00:00.000Z" },
    };
    const winner = await writeDeferral(fixture, renewed);
    assert.equal(winner.status, "applied");
    assert.equal(winner.deferralId, accepted.deferralId);
    assert.deepEqual(await writeDeferral(fixture, delayed), { ...winner, status: "ignored" });
    assert.equal((await writeDeferral(fixture, stale)).status, "rejected");

    const page = await processSyncPull(workspaceId, userId, {
      ...newReader(), includeReviewDeferrals: true, afterHotChangeId: 0, limit: 1,
    });
    const [hold] = page.changes;
    assert.ok(hold?.entityType === "review_deferral");
    assert.equal(hold.changeId, winner.resultingHotChangeId);
    assert.equal(hold.payload.deferredUntil, renewed.payload.deferredUntil);
    const queue = () => transactionWithWorkspaceScope(fixture, (executor) =>
      nextReviewCardInExecutor(executor, workspaceId, null));
    assert.deepEqual(await queue(), { workspaceId, card: null, nextDueAt: renewed.payload.deferredUntil });

    await withPostgresIntegrationFixture(async (other) => {
      const member = await addMember(fixture, other.userId);
      assert.equal((await writeDeferral(member, renewed)).status, "rejected");
      const revisionTwo = { ...laterTap(cardId), payload: { ...current.payload, maintenanceRevision: 2 } };
      assert.equal((await writeDeferral(member, revisionTwo)).status, "applied");
      await removeTag();
      assert.deepEqual(await writeDeferral(fixture, revisionTwo), { ...winner, status: "ignored" });
      assert.equal(await clearDeferrals(member, [cardId]), 1);
      const afterClear = { ...revisionTwo, operationId: randomUUID(), clientUpdatedAt: renewed.clientUpdatedAt };
      assert.equal((await writeDeferral(member, afterClear)).status, "rejected");
    });

    await ownerPool.query("UPDATE content.cards SET maintenance_reset_at = clock_timestamp() WHERE card_id = $1", [cardId]);
    assert.equal((await queue()).card?.cardId, cardId);
    const afterReset = { ...renewed, operationId: randomUUID(), clientUpdatedAt: "2099-01-01T10:00:03Z" };
    assert.equal((await writeDeferral(fixture, afterReset)).status, "rejected");
  });
});

test("deferral writes reject stale schedules and resets while reads invalidate obsolete shared-card holds", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const { userId, workspaceId, cardId, ownerPool } = fixture;
    const tap = laterTap(cardId);
    const reader = { ...newReader(), includeReviewDeferrals: true, afterHotChangeId: 0, limit: 1 };
    const reviewedAt = "2099-01-01T09:00:00Z";
    const reviewedTap = { ...tap, payload: { ...tap.payload, fsrsLastReviewedAt: reviewedAt } };
    const mismatch = await writeDeferral(fixture, reviewedTap);
    assert.equal(mismatch.status, "rejected");
    assert.ok(mismatch.error);
    assert.equal(mismatch.resultingHotChangeId, null);
    await ownerPool.query(
      `UPDATE content.cards SET maintenance_revision = 1, review_deferral_invalidated_revision = 1,
         maintenance_reset_at = '2020-01-01T10:00:00Z', tags = '{tag}' WHERE card_id = $1`,
      [cardId],
    );
    const afterReset = { ...tap, payload: { ...tap.payload, maintenanceRevision: 1 } };
    assert.equal((await writeDeferral(fixture, afterReset)).status, "applied");
    for (const revision of [2, 3]) {
      await ownerPool.query(
        `UPDATE content.cards SET maintenance_revision = $2, tags = '{}',
         maintenance_tag_removals = jsonb_build_object('tag', $2::bigint) WHERE card_id = $1`, [cardId, revision],
      );
      if (revision === 2) await ownerPool.query("UPDATE content.cards SET tags = '{tag}' WHERE card_id = $1", [cardId]);
    }
    const kept = await processSyncPull(workspaceId, userId, reader);
    assert.ok(kept.changes[0]?.entityType === "review_deferral");
    assert.equal(kept.changes[0].payload.deferredUntil, tap.payload.deferredUntil);
    const delayed = { ...afterReset, operationId: randomUUID(), clientUpdatedAt: "2099-01-01T10:00:01Z" };
    assert.equal((await writeDeferral(fixture, delayed)).status, "applied");
    assert.equal((await writeDeferral(fixture, afterReset)).status, "ignored");
    const atRevision = (maintenanceRevision: number) => ({
      ...laterTap(cardId), payload: { ...tap.payload, maintenanceRevision },
    });
    assert.equal((await writeDeferral(fixture, atRevision(3))).status, "ignored");
    assert.equal((await writeDeferral(fixture, atRevision(4))).status, "rejected");
    await withPostgresIntegrationFixture(async (other) => {
      const member = await addMember(fixture, other.userId);
      assert.equal((await writeDeferral(member, afterReset)).status, "applied");
    });
    const queue = await transactionWithWorkspaceScope(fixture, (executor) =>
      nextReviewCardInExecutor(executor, workspaceId, null));
    assert.deepEqual(queue, { workspaceId, card: null, nextDueAt: tap.payload.deferredUntil });
    await ownerPool.query(
      `UPDATE content.cards SET fsrs_card_state = 'review', fsrs_stability = 1, fsrs_difficulty = 5,
       fsrs_scheduled_days = 1, fsrs_last_reviewed_at = $2, due_at = $2, reps = 1 WHERE card_id = $1`,
      [cardId, reviewedAt],
    );
    const stale = await processSyncPull(workspaceId, userId, reader);
    assert.ok(stale.changes[0]?.entityType === "review_deferral");
    assert.equal(stale.changes[0].payload.deferredUntil, null);
    assert.ok(stale.changes[0].payload.deletedAt);
    assert.equal((await writeDeferral(fixture, laterTap(cardId))).status, "rejected");
    const next = await writeDeferral(fixture, {
      ...reviewedTap, operationId: randomUUID(), clientUpdatedAt: "2099-01-01T10:01:00Z",
      payload: { ...reviewedTap.payload, maintenanceRevision: 2 },
    });
    assert.equal(next.status, "applied");
    const canonical = await processSyncPull(workspaceId, userId, reader);
    assert.ok(canonical.changes[0]?.entityType === "review_deferral");
    assert.equal(canonical.changes[0].payload.fsrsLastReviewedAt, "2099-01-01T09:00:00.000Z");
    await ownerPool.query(
      `UPDATE content.cards SET fsrs_card_state = 'new', fsrs_stability = NULL, fsrs_difficulty = NULL,
       fsrs_scheduled_days = NULL, fsrs_last_reviewed_at = NULL, due_at = NULL, reps = 0,
       maintenance_revision = 4, review_deferral_invalidated_revision = 4,
       maintenance_reset_at = '2099-01-01T10:02:00Z' WHERE card_id = $1`,
      [cardId],
    );
    const late = { ...laterTap(cardId), clientUpdatedAt: "2099-01-01T10:03:00Z" };
    assert.equal((await writeDeferral(fixture, late)).status, "rejected");
    const current = { ...late, payload: { ...late.payload, maintenanceRevision: 4 } };
    assert.equal((await writeDeferral(fixture, { ...current, clientUpdatedAt: tap.clientUpdatedAt })).status, "rejected");
    const accepted = await writeDeferral(fixture, current);
    assert.equal(accepted.status, "applied");
    await ownerPool.query("UPDATE content.cards SET status = 'suspended' WHERE card_id = $1", [cardId]);
    assert.equal((await writeDeferral(fixture, { ...current, operationId: randomUUID() })).status, "rejected");
    const suspended = await processSyncPull(workspaceId, userId, reader);
    assert.ok(suspended.changes[0]?.entityType === "review_deferral");
    assert.equal(suspended.changes[0].changeId, accepted.resultingHotChangeId);
    assert.equal(suspended.changes[0].payload.deferredUntil, null);
    assert.equal(suspended.changes[0].payload.maintenanceRevision, 4);
  });
});

test("an offline tap keeps its absolute expiry and a rolled-back clear publishes nothing", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const { userId, workspaceId, cardId, replicaId, ownerPool } = fixture;
    const tap = laterTap(cardId);
    const expired = {
      ...tap, clientUpdatedAt: "2020-01-01T10:00:00Z",
      payload: { ...tap.payload, deferredUntil: "2020-01-01T12:00:00.000Z" },
    };
    const accepted = await writeDeferral(fixture, expired);
    assert.equal(accepted.status, "applied");
    const rollback = new Error("Roll back the card mutation");
    await assert.rejects(transactionWithWorkspaceScope(fixture, async (executor) => {
      const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
      assert.equal(await clearReviewDeferralsInExecutor(executor, lock, [cardId], {
        clientUpdatedAt: fixture.createdAt, lastModifiedByReplicaId: replicaId, lastOperationId: randomUUID(),
      }), 1);
      throw rollback;
    }), rollback);
    const reader = { ...newReader(), includeReviewDeferrals: true };
    const page = await processSyncPull(workspaceId, userId, { ...reader, afterHotChangeId: 0, limit: 1 });
    assert.equal(page.nextHotChangeId, accepted.resultingHotChangeId);
    const [hold] = page.changes;
    assert.ok(hold?.entityType === "review_deferral");
    assert.equal(hold.payload.deferredUntil, expired.payload.deferredUntil);
    assert.equal(hold.payload.deletedAt, null);
    const unchanged = await ownerPool.query(
      `SELECT (SELECT count(*)::int FROM sync.hot_changes WHERE workspace_id = $1) AS changes,
              (SELECT count(*)::int FROM content.review_deferrals WHERE workspace_id = $1 AND deleted_at IS NULL) AS holds,
              (SELECT count(*)::int FROM content.review_events WHERE workspace_id = $1) AS reviews`,
      [workspaceId],
    );
    assert.deepEqual(unchanged.rows, [{ changes: 1, holds: 1, reviews: 0 }]);
  });
});

const advanceInvalidation = `maintenance_revision = maintenance_revision + 1,
  review_deferral_invalidated_revision = maintenance_revision + 1`;
const suspendCard = `status = 'suspended', ${advanceInvalidation}`;
const gradeCard = `fsrs_card_state = 'review', fsrs_stability = 1, fsrs_difficulty = 5, reps = 1,
  fsrs_scheduled_days = 1, fsrs_last_reviewed_at = '2025-01-01T10:00:00.123456Z', due_at = '2025-01-02T10:00:00Z'`;
const resetCard = `${advanceInvalidation}, maintenance_reset_at = clock_timestamp(), fsrs_card_state = 'new',
  fsrs_stability = NULL, fsrs_difficulty = NULL, reps = 0, fsrs_scheduled_days = NULL,
  fsrs_last_reviewed_at = NULL, due_at = NULL`;

async function modelCardInvalidation(
  writer: DeferralWriter,
  cardId: string,
  assignments: typeof suspendCard | typeof gradeCard | typeof resetCard,
): Promise<void> {
  const { workspaceId, replicaId } = writer;
  return transactionWithWorkspaceScope(writer, async (executor) => {
    const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
    const operationId = randomUUID();
    const clientUpdatedAt = new Date().toISOString();
    const result = await executor.query(
      `WITH invalidated_cards AS (
         UPDATE content.cards SET ${assignments}, updated_at = now(), client_updated_at = $3,
           last_modified_by_replica_id = $4, last_operation_id = $5
         WHERE workspace_id = $1 AND card_id = $2
         RETURNING workspace_id, card_id, client_updated_at, last_modified_by_replica_id AS replica_id,
                   last_operation_id AS operation_id
       ), ${reviewDeferralInvalidationCtes}
       SELECT card_id FROM invalidated_cards`, [workspaceId, cardId, clientUpdatedAt, replicaId, operationId],
    );
    assert.equal(result.rowCount, 1);
    await insertSyncChange(executor, workspaceId, lock, "card", cardId, "upsert", replicaId, operationId, clientUpdatedAt);
  });
}

test("missing another member's suspension and reactivation still delivers a permanent private clear", async () => {
  await withPostgresIntegrationFixture(async (owner) => {
    const { workspaceId, userId, cardId } = owner;
    await withPostgresIntegrationFixture(async (other) => {
      const member = await addMember(owner, other.userId);
      const tap = laterTap(cardId);
      const held = await writeDeferral(owner, tap);
      assert.equal(held.status, "applied");
      const reader = { ...newReader(), includeReviewDeferrals: true, limit: 1, afterHotChangeId: held.resultingHotChangeId };
      await modelCardInvalidation(member, cardId, suspendCard);
      const during = await processSyncPull(workspaceId, userId, { ...reader, installationId: randomUUID() });
      const [clear] = during.changes;
      assert.ok(clear?.entityType === "review_deferral" && clear.payload.deletedAt !== null);
      assert.equal(clear.entityId, held.deferralId);
      assert.ok(clear.payload.clientUpdatedAt > tap.clientUpdatedAt);
      assert.equal(clear.payload.deletedAt, clear.payload.clientUpdatedAt);
      assert.equal((await writeDeferral(owner, tap)).status, "rejected");
      const activeId = await transactionWithWorkspaceScope(member, async (executor) => {
        const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
        const privateRows = await executor.query("SELECT 1 FROM content.review_deferrals WHERE workspace_id = $1", [workspaceId]);
        assert.equal(privateRows.rowCount, 0);
        await executor.query("UPDATE content.cards SET status = 'active', updated_at = now() WHERE card_id = $1", [cardId]);
        return insertSyncChange(executor, workspaceId, lock, "card", cardId, "upsert", member.replicaId,
          randomUUID(), new Date().toISOString());
      });
      const missed = await processSyncPull(workspaceId, userId, reader);
      assert.deepEqual(missed.changes, [clear]);
      assert.equal(missed.hasMore, true);
      assert.equal(missed.nextHotChangeId, clear.changeId);
      const cardPage = await processSyncPull(workspaceId, userId, { ...reader, afterHotChangeId: missed.nextHotChangeId });
      const [active] = cardPage.changes;
      assert.ok(active?.entityType === "card" && active.payload.status === "active");
      assert.equal(active.payload.metadata.maintenanceRevision, 1);
      assert.equal(cardPage.nextHotChangeId, activeId);
      assert.equal(cardPage.hasMore, false);
      const legacy = await processSyncPull(workspaceId, userId, { ...newReader(), limit: 1, afterHotChangeId: 0 });
      const hidden = await processSyncPull(workspaceId, member.userId, {
        ...reader, installationId: randomUUID(), afterHotChangeId: 0,
      });
      for (const page of [legacy, hidden]) {
        assert.deepEqual(page.changes, [active]);
        assert.equal(page.hasMore, false);
        assert.equal(page.nextHotChangeId, activeId);
      }
      const fresh = await processSyncBootstrap(workspaceId, userId, {
        ...newReader(), mode: "pull", cursor: null, limit: 1, includeReviewDeferrals: true, reviewDeferralsOnly: true,
      });
      assert.equal(fresh.mode, "pull");
      assert.deepEqual(fresh.entries, [{
        entityId: held.deferralId, entityType: "review_deferral", action: "upsert", payload: clear.payload,
      }]);
      const queue = await transactionWithWorkspaceScope(owner, (executor) =>
        nextReviewCardInExecutor(executor, workspaceId, null));
      assert.equal(queue.card?.cardId, cardId);
      assert.equal((await writeDeferral(owner, { ...tap, operationId: randomUUID() })).status, "rejected");
      const current = {
        ...laterTap(cardId), clientUpdatedAt: "2098-01-01T10:00:00Z", payload: { ...tap.payload, maintenanceRevision: 1 },
      };
      assert.equal((await writeDeferral(owner, current)).status, "applied");
      const renewed = await processSyncPull(workspaceId, userId, { ...reader, afterHotChangeId: 0, limit: 5 });
      assert.deepEqual(renewed.changes.map((change) => change.entityId), [cardId, held.deferralId]);
      const replacement = renewed.changes[1];
      assert.ok(replacement?.entityType === "review_deferral" && replacement.payload.deletedAt === null);
      assert.ok(replacement.payload.clientUpdatedAt > clear.payload.clientUpdatedAt);
    });
  });
});

test("a fast-clock hold cannot cross a grade and reset, or a reset of an already new card", async () => {
  await withPostgresIntegrationFixture(async (owner) => {
    const { workspaceId, userId, cardId } = owner;
    await withPostgresIntegrationFixture(async (other) => {
      const member = await addMember(owner, other.userId);
      const early = laterTap(cardId);
      const delayed = laterTap(cardId);
      const held = await writeDeferral(owner, early);
      assert.equal(held.status, "applied");
      await modelCardInvalidation(member, cardId, gradeCard);
      await modelCardInvalidation(member, cardId, resetCard);
      assert.equal((await writeDeferral(owner, early)).status, "rejected");
      assert.equal((await writeDeferral(member, delayed)).status, "rejected");
      const reader = { ...newReader(), includeReviewDeferrals: true, limit: 10, afterHotChangeId: held.resultingHotChangeId };
      const page = await processSyncPull(workspaceId, userId, reader);
      assert.deepEqual(page.changes.map((entry) => entry.entityId), [held.deferralId, cardId]);
      const [clear, card] = page.changes;
      assert.ok(clear.entityType === "review_deferral" && clear.payload.deletedAt !== null);
      assert.equal(clear.payload.fsrsLastReviewedAt, null);
      assert.ok(card.entityType === "card" && card.payload.fsrsLastReviewedAt === null);
      assert.equal(card.payload.metadata.maintenanceRevision, 1);
      const newTap = { ...laterTap(cardId), payload: { ...early.payload, maintenanceRevision: 1 } };
      const renewed = await writeDeferral(owner, newTap);
      assert.equal(renewed.status, "applied");
      await modelCardInvalidation(member, cardId, resetCard);
      const second = await processSyncPull(workspaceId, userId, { ...reader, afterHotChangeId: renewed.resultingHotChangeId });
      assert.ok(second.changes[0]?.entityType === "review_deferral" && second.changes[0].payload.deletedAt !== null);
      assert.equal((await writeDeferral(owner, newTap)).status, "rejected");
    });
  });
});

test("a newly graded schedule accepts a slower clock and still orders replays by the original tap", async () => {
  await withPostgresIntegrationFixture(async (owner) => {
    const { workspaceId, userId, cardId } = owner;
    const fast = laterTap(cardId);
    const old = await writeDeferral(owner, fast);
    assert.equal(old.status, "applied");
    await modelCardInvalidation(owner, cardId, gradeCard);
    const reader = { ...newReader(), includeReviewDeferrals: true, limit: 10, afterHotChangeId: old.resultingHotChangeId };
    const cleared = await processSyncPull(workspaceId, userId, reader);
    const tombstone = cleared.changes.find((item) => item.entityType === "review_deferral");
    assert.ok(tombstone?.payload.deletedAt && tombstone.payload.clientUpdatedAt > fast.clientUpdatedAt);
    const current = {
      ...laterTap(cardId), clientUpdatedAt: "2098-01-01T10:00:00Z",
      payload: { ...fast.payload, fsrsLastReviewedAt: "2025-01-01T10:00:00.123Z", deferredUntil: "2098-01-01T11:00:00.000Z" },
    };
    const applied = await writeDeferral(owner, current);
    assert.equal(applied.status, "applied");
    assert.equal(applied.deferralId, old.deferralId);
    const first = await processSyncPull(workspaceId, userId, { ...reader, afterHotChangeId: cleared.nextHotChangeId });
    const [hold] = first.changes;
    assert.ok(hold.entityType === "review_deferral" && hold.payload.clientUpdatedAt > tombstone.payload.clientUpdatedAt);
    assert.equal(hold.payload.deferredUntil, current.payload.deferredUntil);
    const newer = { ...current, clientUpdatedAt: "2098-01-01T10:02:00Z", operationId: randomUUID() };
    const winner = await writeDeferral(owner, newer);
    assert.equal(winner.status, "applied");
    assert.equal((await writeDeferral(owner, fast)).status, "rejected");
    for (const replay of [current, newer, { ...current, operationId: randomUUID(), clientUpdatedAt: "2098-01-01T10:01:00Z" }]) {
      assert.deepEqual(await writeDeferral(owner, replay), { ...winner, status: "ignored" });
    }
    const last = await processSyncPull(workspaceId, userId, { ...reader, afterHotChangeId: first.nextHotChangeId });
    const [change] = last.changes;
    assert.ok(change.entityType === "review_deferral" && change.payload.clientUpdatedAt > hold.payload.clientUpdatedAt);
    assert.equal(change.payload.lastOperationId, newer.operationId);
    assert.equal(last.nextHotChangeId, winner.resultingHotChangeId);
    const queue = await transactionWithWorkspaceScope(owner, (executor) =>
      nextReviewCardInExecutor(executor, workspaceId, null));
    assert.deepEqual(queue, { workspaceId, card: null, nextDueAt: current.payload.deferredUntil });
  });
});
