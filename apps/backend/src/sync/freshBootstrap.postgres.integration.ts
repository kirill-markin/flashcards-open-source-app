import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Hono } from "hono";
import pg from "pg";
import { createSyncRoutes } from "../routes/sync";
import type { AppEnv } from "../server/app";
import type { RequestContext } from "../server/requestContext";
import { withPostgresIntegrationFixture } from "../testSupport/postgresIntegration";
import { parseSyncPushInput } from "./contracts/input";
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
      theme: "dark",
      followSystemAppearance: false,
      reviewReactionAnimationsEnabled: true,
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
      await writer.query("LOCK TABLE content.cards IN ACCESS EXCLUSIVE MODE");
      const read = processSyncPull(workspaceId, userId, {
        ...reader, afterHotChangeId: activeChangeId - 1, limit: 1, includeMediaAssets: true,
      });
      const readCompletion = read.then(() => undefined, () => undefined);
      try {
        const deadline = Date.now() + 3000;
        let isReadingCard = false;
        while (!isReadingCard && Date.now() < deadline) {
          const { rows } = await ownerPool.query<{ waiting: boolean }>(
            "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE relation = 'content.cards'::regclass AND mode = 'AccessShareLock' AND NOT granted) AS waiting",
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
