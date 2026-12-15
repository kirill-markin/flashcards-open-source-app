import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { Hono } from "hono";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AgentSqlPayload } from "../aiTools/agentSql/shared";
import { AuthError } from "../auth";
import { resetAuthConfigForTests } from "../auth/config";
import { createCard, getCard, summarizeDeckState, type Card } from "../cards";
import { queryWithWorkspaceScope, transactionWithWorkspaceScope } from "../database";
import { createDeck } from "../decks";
import { createMcpServer } from "../mcp/server";
import { createAgentRoutes } from "../routes/agent";
import type { AppEnv } from "../server/app";
import { createPublicHttpErrorDetails, HttpError } from "../shared/errors";
import {
  computeReviewSchedule,
  createEmptyReviewableCardScheduleState,
  type ReviewRating,
  type ReviewableCardScheduleState,
} from "../scheduling";
import { defaultWorkspaceSchedulerConfig } from "../scheduling/workspaceConfig";
import { parseSyncPushInput } from "../sync/contracts/input";
import { processSyncPull } from "../sync/replication/hotPull";
import { processSyncPush } from "../sync/replication/push";
import { processSyncReviewHistoryPull } from "../sync/replication/reviewHistory";
import { createAgentApiKeyForUser } from "./apiKeys";
import { ensureAgentSyncReplica } from "./syncIdentity";
import type { AgentReviewCardFilter, AgentReviewInput } from "./reviewContract";
import {
  nextReviewCard,
  nextReviewCardInExecutor,
  type AgentReviewResult,
} from "./reviews";

const ratingNames = ["Again", "Hard", "Good", "Easy"] as const;
const reviewedTimeZone = "Europe/Sofia";
const allCards: AgentReviewCardFilter = { kind: "allCards" };

type SeededSchedule = Readonly<{
  state: ReviewableCardScheduleState;
  dueAt: Date;
}>;

/** Replays a rating prefix through the real scheduler to obtain a persistable pre-review state. */
function seedScheduleState(
  cardId: string,
  prefix: ReadonlyArray<ReviewRating>,
  baseTime: number,
): SeededSchedule {
  let state = createEmptyReviewableCardScheduleState(cardId);
  let dueAt = new Date(baseTime);
  for (const [index, rating] of prefix.entries()) {
    const schedule = computeReviewSchedule(
      state,
      defaultWorkspaceSchedulerConfig,
      rating,
      new Date(baseTime + index * 86400_000),
    );
    state = { cardId, ...schedule };
    dueAt = schedule.dueAt;
  }

  return { state, dueAt };
}

test("agent reviews select, filter, and schedule cards the way the first-party clients do", async (t) => {
  assert.ok(
    process.env.TEST_DATABASE_ADMIN_URL,
    "Run with npm run test:postgres-integration",
  );
  const owner = new pg.Pool({
    connectionString: process.env.TEST_DATABASE_ADMIN_URL,
  });
  const userId = randomUUID();
  const workspaceId = randomUUID();
  const seedReplicaId = randomUUID();
  const previousAuthMode = process.env.AUTH_MODE;
  process.env.AUTH_MODE = "cognito";
  resetAuthConfigForTests();
  const app = new Hono<AppEnv>();
  app.onError((error, context) => {
    if (error instanceof HttpError) {
      return context.json(
        {
          error: error.message,
          code: error.code,
          details: createPublicHttpErrorDetails(error.details) ?? undefined,
        },
        error.statusCode as 400,
      );
    }
    if (error instanceof AuthError) {
      return context.json(
        { error: error.message, code: "AUTH_REQUIRED" },
        error.statusCode as 400,
      );
    }
    throw error;
  });
  app.route("/", createAgentRoutes({ allowedOrigins: [] }));

  try {
    const setup = await owner.connect();
    try {
      await setup.query("BEGIN");
      await setup.query("INSERT INTO org.user_settings (user_id) VALUES ($1)", [
        userId,
      ]);
      await setup.query(
        "INSERT INTO org.workspaces (workspace_id, name, fsrs_client_updated_at, fsrs_last_modified_by_replica_id, fsrs_last_operation_id) VALUES ($1, 'Agent review integration', $2, $3, 'seed')",
        [workspaceId, "2026-01-01T00:00:00.000Z", seedReplicaId],
      );
      await setup.query(
        "INSERT INTO org.workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')",
        [workspaceId, userId],
      );
      await setup.query(
        "INSERT INTO sync.workspace_replicas (replica_id, workspace_id, user_id, actor_kind, actor_key, platform, app_version) VALUES ($1, $2, $3, 'workspace_seed', 'workspace-seed', 'system', 'test')",
        [seedReplicaId, workspaceId, userId],
      );
      await setup.query(
        "UPDATE org.user_settings SET workspace_id = $1, progress_time_zone = 'Europe/Sofia' WHERE user_id = $2",
        [workspaceId, userId],
      );
      await setup.query("COMMIT");
    } finally {
      setup.release();
    }
    const { apiKey, connection } = await createAgentApiKeyForUser(
      userId,
      "Review integration",
    );
    const actor = {
      userId,
      workspaceId,
      connectionId: connection.connectionId,
    };
    const replicaId = await ensureAgentSyncReplica(
      workspaceId,
      userId,
      connection.connectionId,
    );
    const post = (
      action: string,
      body: unknown,
      token: string | null = apiKey,
    ) =>
      app.request(`/agent/reviews/${action}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token === null ? {} : { Authorization: `ApiKey ${token}` }),
        },
        body: JSON.stringify(body),
      });
    const postWithoutBody = (action: string) =>
      app.request(`/agent/reviews/${action}`, {
        method: "POST",
        headers: { Authorization: `ApiKey ${apiKey}` },
      });
    const readCode = async (response: Response): Promise<string> =>
      ((await response.json()) as { code: string }).code;
    const makeCard = (
      tags: ReadonlyArray<string>,
      createdAt: string,
    ) =>
      createCard(
        userId,
        workspaceId,
        { frontText: "Question only?", backText: "Secret answer", tags },
        {
          clientUpdatedAt: createdAt,
          lastModifiedByReplicaId: replicaId,
          lastOperationId: randomUUID(),
        },
      );
    const submit = async (
      input: AgentReviewInput,
    ): Promise<AgentReviewResult> => {
      const response = await post("submit", input);
      assert.equal(response.status, 200, await response.clone().text());
      return ((await response.json()) as { data: AgentReviewResult }).data;
    };
    const tombstoneEveryCard = () =>
      owner.query(
        "UPDATE content.cards SET deleted_at = now() WHERE workspace_id = $1 AND deleted_at IS NULL",
        [workspaceId],
      );
    const scheduleCard = (
      cardId: string,
      dueAt: string,
      lastReviewedAt: string,
    ) =>
      owner.query(
        [
          "UPDATE content.cards SET due_at = $2, fsrs_last_reviewed_at = $3,",
          "reps = 1, lapses = 0, fsrs_card_state = 'review', fsrs_step_index = NULL,",
          "fsrs_stability = 10, fsrs_difficulty = 5, fsrs_scheduled_days = 1",
          "WHERE card_id = $1",
        ].join(" "),
        [cardId, dueAt, lastReviewedAt],
      );
    const deferCards = async (cardIds: ReadonlyArray<string>, until: string) => {
      const result = await queryWithWorkspaceScope(
        actor,
        `
        INSERT INTO content.review_deferrals (
          user_id, workspace_id, card_id, deferred_until, observed_fsrs_last_reviewed_at,
          observed_maintenance_revision, client_updated_at, last_modified_by_replica_id, last_operation_id
        )
        SELECT security.current_user_id(), workspace_id, card_id, $3, fsrs_last_reviewed_at,
               maintenance_revision, now(), $4, gen_random_uuid()
        FROM content.cards WHERE workspace_id = $1 AND card_id = ANY($2::uuid[])`,
        [workspaceId, cardIds, until, replicaId],
      );
      assert.equal(result.rowCount, cardIds.length);
    };
    const sql = async (statement: string): Promise<AgentSqlPayload> => {
      const response = await app.request("/agent/sql/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `ApiKey ${apiKey}` },
        body: JSON.stringify({ sql: statement }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return ((await response.json()) as { data: AgentSqlPayload }).data;
    };
    const device = { installationId: randomUUID(), platform: "ios", isAutomation: true } as const;
    const cardOperation = (card: Card, clientUpdatedAt: string) => ({
      entityType: "card",
      action: "upsert",
      entityId: card.cardId,
      operationId: randomUUID(),
      clientUpdatedAt,
      payload: card,
    }) as const;
    const push = (operation: ReturnType<typeof cardOperation> & { statusOnly?: true }) =>
      processSyncPush(workspaceId, userId, parseSyncPushInput({ ...device, operations: [operation] }));

    await t.test("agent SQL changes suspension and review skips suspended cards", async () => {
      await tombstoneEveryCard();
      const inserted = await sql("INSERT INTO cards (front_text, back_text, status) VALUES ('Question?', 'Answer', 'suspended') RETURNING card_id, status");
      assert.equal(inserted.statementType, "insert");
      const card = inserted.rows[0];
      assert.equal(card?.status, "suspended");
      const cardId = card.card_id;
      assert.ok(typeof cardId === "string");
      const where = `WHERE card_id = '${cardId}'`;
      const review = { cardId, reviewId: randomUUID(), rating: "Good", reviewedTimeZone } as const;
      const current = await getCard(userId, workspaceId, cardId);
      const future = new Date(Date.now() + 60_000).toISOString();
      const suspend = (await push({ ...cardOperation(current, future), statusOnly: true })).operations[0];
      assert.equal(suspend?.status, "applied");
      const rejected = await post("submit", review);
      assert.equal(rejected.status, 409);
      assert.equal(await readCode(rejected), "CARD_SUSPENDED");

      const resumed = await sql(`UPDATE cards SET status = 'active' ${where} RETURNING status`);
      assert.equal(resumed.statementType, "update");
      assert.equal(resumed.affectedCount, 1);
      assert.deepEqual(resumed.rows, [{ status: "active" }]);
      assert.equal((await push({ ...cardOperation(current, future), statusOnly: true })).operations[0]?.status, "ignored");
      assert.equal((await getCard(userId, workspaceId, cardId)).status, "active");
      assert.equal((await nextReviewCard(actor, allCards)).card?.cardId, cardId);
      const reviewed = await submit(review);

      const batch = await sql([
        `UPDATE cards SET status = 'suspended', back_text = 'New answer' ${where} RETURNING status, back_text`,
        `UPDATE cards SET front_text = 'Agent question?' ${where} AND status = 'suspended'`,
      ].join("; "));
      assert.equal(batch.statementType, "batch");
      assert.equal(batch.affectedCountTotal, 2);
      assert.deepEqual(batch.statements[0]?.rows, [{ status: "suspended", back_text: "New answer" }]);
      assert.deepEqual(await nextReviewCard(actor, allCards), { workspaceId, card: null, nextDueAt: null });
      const stored = await getCard(userId, workspaceId, cardId);
      assert.equal(stored.status, "suspended");
      assert.equal(stored.dueAt, reviewed.dueAt);
      assert.equal(stored.backText, "New answer");
      const duplicate = await post("submit", review);
      assert.equal(duplicate.status, 409);
      assert.equal(await readCode(duplicate), "REVIEW_EVENT_CONFLICT");
    });

    await t.test("agent writes supersede a snapshot ahead of the server clock", async (t) => {
      await tombstoneEveryCard();
      const now = Date.now();
      const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
      for (const action of ["edit", "delete", "review"] as const) {
        await t.test(action, async () => {
          const original = await makeCard([], at(0));
          const { cardId } = original;
          const where = `WHERE card_id = '${cardId}'`;
          assert.equal((await push(cardOperation({ ...original, frontText: "Future question?" }, at(20))))
            .operations[0]?.status, "applied");
          const correction = await push({ ...cardOperation(original, at(21)), statusOnly: true });
          const cursor = correction.operations[0]?.resultingHotChangeId;
          assert.ok(cursor);
          const previous = await getCard(userId, workspaceId, cardId);

          const reviewed = action === "review"
            ? await submit({ cardId, reviewId: randomUUID(), rating: "Good", reviewedTimeZone })
            : null;
          if (action === "edit") {
            await sql(`UPDATE cards SET back_text = 'Agent answer' ${where}`);
          }
          if (action === "delete") {
            await sql(`DELETE FROM cards ${where}`);
          }

          const stale = await push(cardOperation(original, at(10)));
          assert.equal(stale.operations[0]?.status, "ignored");
          const hot = await processSyncPull(workspaceId, userId, { ...device, afterHotChangeId: cursor, limit: 20 });
          const change = hot.changes.find((entry) => entry.entityType === "card" && entry.entityId === cardId);
          assert.ok(change?.entityType === "card");
          assert.equal(change.changeId, stale.operations[0]?.resultingHotChangeId);
          assert.ok(change.payload.clientUpdatedAt > previous.clientUpdatedAt);
          assert.equal(change.payload.frontText, "Future question?");
          if (action === "edit") {
            assert.equal(change.payload.backText, "Agent answer");
            const afterAuthoredAt = new Date(Date.parse(at(20)) + 2).toISOString();
            const newer = await push(cardOperation({ ...original, backText: "Later answer" }, afterAuthoredAt));
            assert.equal(newer.operations[0]?.status, "applied");
          }
          if (action === "delete") {
            assert.ok(change.payload.deletedAt !== null && change.payload.deletedAt < at(10));
          }
          if (reviewed !== null) {
            assert.equal(change.payload.reps, 1);
            assert.equal(change.payload.dueAt, reviewed.dueAt);
            assert.equal(change.payload.fsrsLastReviewedAt, reviewed.reviewedAt);
            const history = await processSyncReviewHistoryPull(workspaceId, userId, {
              ...device, afterReviewSequenceId: 0, limit: 20,
            });
            const event = history.reviewEvents.find((item) => item.reviewEventId === reviewed.reviewEventId);
            assert.equal(event?.reviewedAtClient, reviewed.reviewedAt);
            assert.ok(reviewed.reviewedAt < at(10));
          }
        });
      }
    });

    await t.test(
      "the queue puts recently reviewed due cards first, then other due cards, then new cards",
      async () => {
        await tombstoneEveryCard();
        const now = Date.now();
        const at = (minutes: number) =>
          new Date(now + minutes * 60_000).toISOString();
        const recentEarly = await makeCard([], "2026-01-02T00:00:00.000Z");
        await scheduleCard(recentEarly.cardId, at(-120), at(-30));
        const tieLeft = await makeCard([], "2026-01-03T00:00:00.000Z");
        await scheduleCard(tieLeft.cardId, at(-60), at(-30));
        const tieRight = await makeCard([], "2026-01-03T00:00:00.000Z");
        await scheduleCard(tieRight.cardId, at(-60), at(-45));
        const longOverdue = await makeCard([], "2026-01-04T00:00:00.000Z");
        await scheduleCard(longOverdue.cardId, at(-600), at(-90));
        const future = await makeCard([], "2026-01-05T00:00:00.000Z");
        await scheduleCard(future.cardId, at(60), at(-30));
        const newOlder = await makeCard([], "2026-01-01T00:00:00.000Z");
        const newYounger = await makeCard([], "2026-01-06T00:00:00.000Z");

        const drained: Array<string> = [];
        for (;;) {
          const next = await nextReviewCard(actor, allCards);
          if (next.card === null) {
            break;
          }
          drained.push(next.card.cardId);
          await owner.query(
            "UPDATE content.cards SET deleted_at = now() WHERE card_id = $1",
            [next.card.cardId],
          );
        }

        assert.deepEqual(drained, [
          recentEarly.cardId,
          ...[tieLeft.cardId, tieRight.cardId].sort(),
          longOverdue.cardId,
          newOlder.cardId,
          newYounger.cardId,
        ]);
        assert.equal(drained.includes(future.cardId), false);
      },
    );

    await t.test(
      "tags match any of, a deck resolves its tags to stored spellings, and both empty inputs keep their asymmetry",
      async () => {
        await tombstoneEveryCard();
        const alpha = await makeCard(["alpha"], "2026-02-01T00:00:00.000Z");
        const beta = await makeCard(["beta"], "2026-02-02T00:00:00.000Z");
        const untagged = await makeCard([], "2026-02-03T00:00:00.000Z");
        const deckMetadata = {
          clientUpdatedAt: "2026-02-01T00:00:00.000Z",
          lastModifiedByReplicaId: replicaId,
          lastOperationId: randomUUID(),
        };
        const betaDeck = await createDeck(
          userId,
          workspaceId,
          {
            name: "Beta",
            filterDefinition: { version: 2, tags: ["beta"] },
          },
          deckMetadata,
        );
        const everythingDeck = await createDeck(
          userId,
          workspaceId,
          {
            name: "Everything",
            filterDefinition: { version: 2, tags: [] },
          },
          { ...deckMetadata, lastOperationId: randomUUID() },
        );
        const upperBetaAndStaleDeck = await createDeck(
          userId,
          workspaceId,
          {
            name: "Beta upper and stale",
            filterDefinition: { version: 2, tags: ["BeTa", "absent"] },
          },
          { ...deckMetadata, lastOperationId: randomUUID() },
        );

        const firstCardId = async (
          filter: AgentReviewCardFilter,
        ): Promise<string | null> =>
          (await nextReviewCard(actor, filter)).card?.cardId ?? null;
        assert.equal(await firstCardId(allCards), alpha.cardId);
        assert.equal(
          await firstCardId({ kind: "tags", tags: ["beta"] }),
          beta.cardId,
        );
        assert.equal(
          await firstCardId({ kind: "tags", tags: ["beta", "alpha"] }),
          alpha.cardId,
        );
        // A requested name reaches the card query as the workspace's own spelling, and a name the
        // workspace does not use is refused instead of reading back as an empty queue.
        assert.equal(
          await firstCardId({ kind: "tags", tags: ["BeTa"] }),
          beta.cardId,
        );
        const absent = await post("next", { tags: ["absent"] });
        assert.equal(absent.status, 400);
        assert.equal(await readCode(absent), "REVIEW_INPUT_INVALID");
        // An explicitly empty tag filter selects nothing, while a deck without tags selects everything.
        assert.equal(await firstCardId({ kind: "tags", tags: [] }), null);
        assert.equal(
          await firstCardId({ kind: "deck", deckId: betaDeck.deckId }),
          beta.cardId,
        );
        // A deck resolves its tags to the workspace's spellings, so a casing no card stores still
        // reviews that deck's cards, while a name no card carries drops out instead of refusing the
        // deck or widening it back to the workspace.
        assert.equal(
          await firstCardId({
            kind: "deck",
            deckId: upperBetaAndStaleDeck.deckId,
          }),
          beta.cardId,
        );
        assert.equal(
          await firstCardId({ kind: "deck", deckId: everythingDeck.deckId }),
          alpha.cardId,
        );
        // A name the workspace does use still answers card: null once its cards are not due, so the
        // refusal stays reserved for a name no card carries.
        const now = Date.now();
        await scheduleCard(
          beta.cardId,
          new Date(now + 60 * 60_000).toISOString(),
          new Date(now - 30 * 60_000).toISOString(),
        );
        assert.equal(await firstCardId({ kind: "tags", tags: ["beta"] }), null);
        await owner.query(
          "UPDATE content.cards SET deleted_at = now() WHERE card_id = ANY($1::uuid[])",
          [[alpha.cardId, beta.cardId]],
        );
        // Tombstoning the only cards that carried them leaves both names outside the workspace.
        assert.equal(
          (await post("next", { tags: ["alpha", "beta"] })).status,
          400,
        );
        // The workspace saved the same name into this deck, so it is dropped rather than refused,
        // and the deck matches no card: the untagged card the next assertion reaches shows the
        // queue stayed narrowed rather than widening back to the workspace.
        assert.equal(
          await firstCardId({ kind: "deck", deckId: betaDeck.deckId }),
          null,
        );
        assert.equal(
          await firstCardId({ kind: "deck", deckId: everythingDeck.deckId }),
          untagged.cardId,
        );
        assert.equal(
          (await post("next", { tags: ["beta"], deckId: betaDeck.deckId }))
            .status,
          400,
        );
        assert.equal(
          (await post("next", { deckId: randomUUID() })).status,
          404,
        );
      },
    );

    await t.test(
      "personal deferrals skip the head of each bucket before LIMIT and preserve other members' queues",
      async (t) => {
        await tombstoneEveryCard();
        const now = Date.now();
        const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
        const memberId = randomUUID();
        await owner.query("INSERT INTO org.user_settings (user_id) VALUES ($1)", [memberId]);
        t.after(async () => {
          await owner.query("DELETE FROM org.user_settings WHERE user_id = $1", [memberId]);
        });
        await owner.query(
          "INSERT INTO org.workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'member')",
          [workspaceId, memberId],
        );
        const member = { ...actor, userId: memberId };
        const recent = await makeCard(["red", "blue"], at(-500));
        const recentNext = await makeCard(["blue"], at(-490));
        const overdue = await makeCard(["red"], at(-480));
        const overdueNext = await makeCard(["red", "blue"], at(-470));
        const fresh = await makeCard(["red", "blue"], at(-460));
        const freshNext = await makeCard(["red"], at(-450));
        await scheduleCard(recent.cardId, at(-10), at(-20));
        await scheduleCard(recentNext.cardId, at(-10), at(-20));
        await scheduleCard(overdue.cardId, at(-120), at(-240));
        await scheduleCard(overdueNext.cardId, at(-90), at(-240));
        const initial = await summarizeDeckState(userId, workspaceId);
        assert.equal(initial.dueCards, 6);
        await deferCards([recent.cardId, overdue.cardId, fresh.cardId], at(30));
        const tags = { kind: "tags", tags: ["RED", "blue"] } as const;
        for (const [index, card] of [recentNext, overdueNext, freshNext].entries()) {
          assert.equal((await nextReviewCard(actor, tags)).card?.cardId, card.cardId);
          assert.deepEqual(await summarizeDeckState(userId, workspaceId), { ...initial, dueCards: 3 - index });
          await deferCards([card.cardId], at(60));
        }
        assert.deepEqual(await nextReviewCard(actor, allCards), { workspaceId, card: null, nextDueAt: at(30) });
        assert.deepEqual(await summarizeDeckState(userId, workspaceId), { ...initial, dueCards: 0 });
        assert.equal((await nextReviewCard(member, tags)).card?.cardId, recent.cardId);
        assert.deepEqual(await summarizeDeckState(memberId, workspaceId), initial);
        assert.equal((await getCard(userId, workspaceId, recent.cardId)).dueAt, at(-10));
        assert.equal((await getCard(userId, workspaceId, fresh.cardId)).dueAt, null);
      },
    );

    await t.test(
      "an empty selection returns the earliest actual availability of scheduled and held new cards",
      async () => {
        await tombstoneEveryCard();
        const now = Date.now();
        const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
        const fresh = await makeCard(["fresh", "mixed"], at(-500));
        const later = await makeCard(["later", "mixed"], at(-490));
        const earlier = await makeCard(["early"], at(-480));
        const scheduled = await makeCard(["scheduled", "mixed"], at(-470));
        const suspended = await makeCard(["mixed"], at(-460));
        const deleted = await makeCard(["mixed"], at(-450));
        await scheduleCard(later.cardId, at(120), at(-180));
        await scheduleCard(earlier.cardId, at(5), at(-180));
        await scheduleCard(scheduled.cardId, at(15), at(-180));
        await deferCards([suspended.cardId, deleted.cardId, later.cardId], at(2));
        await deferCards([fresh.cardId], at(20));
        await deferCards([earlier.cardId], at(10));
        await owner.query("UPDATE content.cards SET status = 'suspended' WHERE card_id = $1", [suspended.cardId]);
        await owner.query("UPDATE content.cards SET deleted_at = now() WHERE card_id = $1", [deleted.cardId]);
        const deck = await createDeck(userId, workspaceId, {
          name: "Mixed returns",
          filterDefinition: { version: 2, tags: ["MIXED"] },
        }, { clientUpdatedAt: at(-440), lastModifiedByReplicaId: replicaId, lastOperationId: randomUUID() });
        const expectReturn = async (filter: AgentReviewCardFilter, nextDueAt: string | null) => {
          assert.deepEqual(await nextReviewCard(actor, filter), { workspaceId, card: null, nextDueAt });
        };
        await expectReturn(allCards, at(10));
        await expectReturn({ kind: "deck", deckId: deck.deckId }, at(15));
        await expectReturn({ kind: "tags", tags: ["later"] }, at(120));
        await expectReturn({ kind: "tags", tags: ["fresh", "later"] }, at(20));
        await expectReturn({ kind: "tags", tags: [] }, null);
        assert.deepEqual(await summarizeDeckState(userId, workspaceId), {
          totalCards: 5, dueCards: 0, newCards: 2, reviewedCards: 3, totalReps: 3, totalLapses: 0,
        });
        const reveal = await post("reveal", { cardId: fresh.cardId });
        assert.equal(reveal.status, 200);
        const grade = await submit({ cardId: fresh.cardId, reviewId: randomUUID(), rating: "Good", reviewedTimeZone });
        assert.equal(grade.reps, 1);
        await expectReturn({ kind: "tags", tags: ["fresh"] }, grade.dueAt);
      },
    );

    await t.test("only the current schedule and reset basis can hold a card", async () => {
      await tombstoneEveryCard();
      const now = Date.now();
      const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
      const edited = await makeCard(["keep", "remove"], at(-500));
      const reset = await makeCard(["reset"], at(-490));
      const reviewed = await makeCard(["reviewed"], at(-480));
      const cleared = await makeCard(["cleared"], at(-470));
      const skewed = await makeCard(["skewed"], at(-460));
      await scheduleCard(reviewed.cardId, at(-200), at(-250));
      await owner.query("UPDATE content.cards SET maintenance_reset_at = $2 WHERE card_id = $1", [edited.cardId, at(-30)]);
      await deferCards([edited.cardId, reset.cardId, reviewed.cardId, cleared.cardId, skewed.cardId], at(60));
      await owner.query(`
        UPDATE content.cards SET tags = '{keep}', maintenance_revision = 1,
          maintenance_tag_removals = '{"remove":1}' WHERE card_id = $1`, [edited.cardId]);
      await owner.query("UPDATE content.cards SET maintenance_reset_at = now() WHERE card_id = $1", [reset.cardId]);
      await owner.query("UPDATE content.review_deferrals SET client_updated_at = $2 WHERE card_id = $1",
        [skewed.cardId, at(10)]);
      await owner.query("UPDATE content.cards SET maintenance_revision = 1, maintenance_reset_at = now() WHERE card_id = $1",
        [skewed.cardId]);
      await scheduleCard(reviewed.cardId, at(-90), at(-100));
      await owner.query(
        "UPDATE content.review_deferrals SET deleted_at = now(), deferred_until = NULL WHERE card_id = $1",
        [cleared.cardId],
      );
      assert.deepEqual(await nextReviewCard(actor, { kind: "tags", tags: ["keep"] }),
        { workspaceId, card: null, nextDueAt: at(60) });
      for (const card of [reset, reviewed, cleared, skewed]) {
        assert.equal((await nextReviewCard(actor, { kind: "tags", tags: card.tags })).card?.cardId, card.cardId);
      }
      assert.equal((await summarizeDeckState(userId, workspaceId)).dueCards, 4);

      await scheduleCard(cleared.cardId, at(-120), at(-180));
      await transactionWithWorkspaceScope(actor, async (executor) => {
        await executor.query(`
          UPDATE content.cards SET due_at = now(), fsrs_last_reviewed_at = now() - interval '1 hour'
          WHERE card_id = $1`, [reviewed.cardId]);
        await executor.query(`
          UPDATE content.review_deferrals SET deferred_until = now(),
            observed_fsrs_last_reviewed_at = now() - interval '1 hour' WHERE card_id = $1`, [reviewed.cardId]);
        assert.equal((await nextReviewCardInExecutor(executor, workspaceId, null)).card?.cardId, reviewed.cardId);
      });
    });

    await t.test(
      "a submitted review takes the workspace scheduler's schedule at the server-stamped instant",
      async () => {
        const baseTime = Date.now() - 7 * 86400_000;
        // The expected schedule comes from the scheduler the endpoint itself calls, so these cases
        // prove delegation, the server-stamped instant, and the withheld answer, not the schedule
        // itself. A first review and a lapse from review reach every one of those.
        for (const [stateName, prefix, rating] of [
          ["new", [], 2],
          ["review", [3], 0],
        ] as const) {
          const card = await makeCard([], "2026-03-01T00:00:00.000Z");
          const seeded = seedScheduleState(card.cardId, prefix, baseTime);
          assert.equal(seeded.state.fsrsCardState, stateName);
          if (prefix.length > 0) {
            await owner.query(
              [
                "UPDATE content.cards SET due_at = $2, reps = $3, lapses = $4, fsrs_card_state = $5,",
                "fsrs_step_index = $6, fsrs_stability = $7, fsrs_difficulty = $8,",
                "fsrs_last_reviewed_at = $9, fsrs_scheduled_days = $10 WHERE card_id = $1",
              ].join(" "),
              [
                card.cardId,
                seeded.dueAt,
                seeded.state.reps,
                seeded.state.lapses,
                seeded.state.fsrsCardState,
                seeded.state.fsrsStepIndex,
                seeded.state.fsrsStability,
                seeded.state.fsrsDifficulty,
                seeded.state.fsrsLastReviewedAt,
                seeded.state.fsrsScheduledDays,
              ],
            );
          }

          const result = await submit({
            cardId: card.cardId,
            reviewId: randomUUID(),
            rating: ratingNames[rating],
            reviewedTimeZone,
          });
          const persisted = await getCard(userId, workspaceId, card.cardId);
          // The server owns the review instant, so the schedule is verified against the
          // instant it stamped rather than against anything the request could have supplied.
          // That instant is also the card's LWW clock, so a later client snapshot can only
          // overwrite this review when it genuinely postdates it.
          assert.equal(result.reviewedAt, persisted.fsrsLastReviewedAt);
          assert.equal(result.reviewedAt, persisted.clientUpdatedAt);
          const reviewedAt = new Date(result.reviewedAt);
          const expected = computeReviewSchedule(
            seeded.state,
            defaultWorkspaceSchedulerConfig,
            rating,
            reviewedAt,
          );
          assert.equal(result.rating, ratingNames[rating]);
          assert.equal(result.dueAt, expected.dueAt.toISOString());
          assert.equal(
            result.intervalSeconds,
            (expected.dueAt.getTime() - reviewedAt.getTime()) / 1000,
          );
          assert.equal(result.scheduledDays, expected.fsrsScheduledDays);
          assert.equal(result.state, expected.fsrsCardState);
          assert.equal(result.reps, expected.reps);
          assert.equal(result.lapses, expected.lapses);
          assert.equal("backText" in result, false);
          assert.equal(persisted.fsrsStability, expected.fsrsStability);
          assert.equal(persisted.fsrsDifficulty, expected.fsrsDifficulty);
          assert.equal(persisted.fsrsStepIndex, expected.fsrsStepIndex);
        }
      },
    );

    const retryCard = await makeCard([], "2026-04-01T00:00:00.000Z");
    const retryInput: AgentReviewInput = {
      workspaceId,
      cardId: retryCard.cardId,
      reviewId: randomUUID(),
      rating: "Good",
      reviewedTimeZone,
    };
    let original: AgentReviewResult;

    await t.test(
      "a retried submission reports the stored schedule and records nothing twice",
      async () => {
        original = await submit(retryInput);
        const retry = await post("submit", retryInput);
        assert.equal(retry.status, 409);
        const body = (await retry.json()) as {
          code: string;
          details?: { reviewSchedule?: Record<string, unknown> };
        };
        assert.equal(body.code, "REVIEW_EVENT_CONFLICT");
        assert.deepEqual(body.details?.reviewSchedule, {
          cardId: retryCard.cardId,
          dueAt: original.dueAt,
          intervalSeconds: original.intervalSeconds,
          scheduledDays: original.scheduledDays,
          state: original.state,
          reps: original.reps,
          lapses: original.lapses,
        });
        const counts = await owner.query(
          "SELECT (SELECT count(*) FROM content.review_events WHERE card_id = $1) AS events, (SELECT count(*) FROM sync.hot_changes WHERE entity_id = $1::text AND operation_id = $2) AS changes",
          [retryCard.cardId, `agent-review:${retryInput.reviewId}`],
        );
        assert.deepEqual(counts.rows[0], { events: "1", changes: "1" });
        const persisted = await getCard(userId, workspaceId, retryCard.cardId);
        assert.equal(persisted.reps, original.reps);
        assert.equal(persisted.dueAt, original.dueAt);
        const progress = await owner.query(
          "SELECT (SELECT count(*) FROM content.review_events WHERE reviewed_by_user_id = $1) AS events, (SELECT sum(review_count) FROM progress.user_active_review_days WHERE reviewed_by_user_id = $1) AS progress",
          [userId],
        );
        assert.equal(progress.rows[0].events, progress.rows[0].progress);
      },
    );

    await t.test(
      "a card whose last review is not in the past is stale, unless this reviewId's review already landed",
      async () => {
        const card = await makeCard([], "2026-04-02T00:00:00.000Z");
        const landedInput: AgentReviewInput = {
          cardId: card.cardId,
          reviewId: randomUUID(),
          rating: "Good",
          reviewedTimeZone,
        };
        const landed = await submit(landedInput);
        const injectedDueAt = "2026-04-02T06:00:00.000Z";
        await owner.query(
          "UPDATE content.cards SET fsrs_last_reviewed_at = now() + interval '1 hour', due_at = $2 WHERE card_id = $1",
          [card.cardId, injectedDueAt],
        );
        const stale = await post("submit", {
          ...landedInput,
          reviewId: randomUUID(),
        });
        assert.equal(stale.status, 409);
        assert.equal(await readCode(stale), "REVIEW_STALE");
        // The stored review instant sits in the future, but this reviewId's review already landed,
        // so the retry is owed the card's schedule rather than a staleness report it cannot act on.
        const retry = await post("submit", landedInput);
        assert.equal(retry.status, 409);
        const body = (await retry.json()) as {
          code: string;
          details?: { reviewSchedule?: Record<string, unknown> };
        };
        assert.equal(body.code, "REVIEW_EVENT_CONFLICT");
        assert.equal(body.details?.reviewSchedule?.cardId, card.cardId);
        assert.equal(body.details?.reviewSchedule?.dueAt, injectedDueAt);
        // due_at was injected behind the future review instant, so the schedule describes no
        // interval whatever the scheduler's learning steps are.
        assert.equal(body.details?.reviewSchedule?.intervalSeconds, null);
        assert.equal(body.details?.reviewSchedule?.reps, landed.reps);
        assert.equal((await getCard(userId, workspaceId, card.cardId)).reps, 1);
      },
    );

    await t.test(
      "a reviewId already spent on another card is refused by its own code, and that card is untouched",
      async () => {
        const spent = await makeCard([], "2026-04-04T00:00:00.000Z");
        const spentInput: AgentReviewInput = {
          cardId: spent.cardId,
          reviewId: randomUUID(),
          rating: "Good",
          reviewedTimeZone,
        };
        await submit(spentInput);
        // Both reads of the dedup key have to tell this reuse apart from this reviewId's own retry:
        // the staleness pre-check, which a card whose stored review instant is not in the past
        // reaches first, and the append's own conflict. Answering the duplicate contract on either
        // would report the untouched card's schedule and drop the learner's rating in silence.
        for (const [pathName, injectFutureReviewInstant] of [
          ["the append conflict", false],
          ["the staleness pre-check", true],
        ] as const) {
          const other = await makeCard([], "2026-04-05T00:00:00.000Z");
          const landed = await submit({
            cardId: other.cardId,
            reviewId: randomUUID(),
            rating: "Good",
            reviewedTimeZone,
          });
          if (injectFutureReviewInstant) {
            await owner.query(
              "UPDATE content.cards SET fsrs_last_reviewed_at = now() + interval '1 hour' WHERE card_id = $1",
              [other.cardId],
            );
          }
          const reused = await post("submit", {
            ...spentInput,
            cardId: other.cardId,
          });
          assert.equal(reused.status, 409, pathName);
          assert.equal(
            await readCode(reused),
            "REVIEW_ID_CARD_MISMATCH",
            pathName,
          );
          const persisted = await getCard(userId, workspaceId, other.cardId);
          assert.equal(persisted.reps, landed.reps, pathName);
          assert.equal(persisted.dueAt, landed.dueAt, pathName);
        }
      },
    );

    await t.test(
      "the contract owns the clock, requires a timezone, and accepts a body-less read",
      async () => {
        for (const patch of [
          { reviewedAtClient: "2026-04-03T09:00:00.000Z" },
          { reviewedTimeZone: undefined },
          { reviewedTimeZone: "Invalid/Zone" },
          { rating: "perfectly remembered" },
          { rating: "good" },
          { fsrsStability: 100 },
        ]) {
          const response = await post("submit", {
            ...retryInput,
            reviewId: randomUUID(),
            ...patch,
          });
          assert.equal(response.status, 400, JSON.stringify(patch));
          assert.equal(await readCode(response), "REVIEW_INPUT_INVALID");
        }
        assert.equal((await postWithoutBody("next")).status, 200);
        assert.equal((await postWithoutBody("reveal")).status, 400);
      },
    );

    await t.test(
      "the committed review reaches both the hot and the review-history sync lanes",
      async () => {
        const installationId = randomUUID();
        const hot = await processSyncPull(workspaceId, userId, {
          installationId,
          platform: "web",
          afterHotChangeId: 0,
          limit: 100,
        });
        const history = await processSyncReviewHistoryPull(workspaceId, userId, {
          installationId,
          platform: "web",
          afterReviewSequenceId: 0,
          limit: 100,
        });
        assert.match(JSON.stringify(hot), new RegExp(retryCard.cardId));
        assert.match(JSON.stringify(hot), /agent-review:/);
        assert.match(
          JSON.stringify(history),
          new RegExp(original!.reviewEventId),
        );
      },
    );

    await t.test(
      "MCP publishes the strict schemas, keeps the answer behind reveal, and honours the filters",
      async () => {
        const server = createMcpServer(
          { ...actor, selectedWorkspaceId: workspaceId },
          "https://example.test",
          "https://example.test/icon.svg",
          { caller: "review-test", recordInvokedTool: () => {}, recordToolOutcome: () => {} },
        );
        const client = new Client({ name: "voice-client-test", version: "1" });
        const [clientTransport, serverTransport] =
          InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        try {
          const tools = (await client.listTools()).tools;
          const submitTool = tools.find(
            (entry) => entry.name === "submit_review",
          )!;
          assert.deepEqual(submitTool.annotations, {
            title: "Submit flashcard review",
            readOnlyHint: false,
            destructiveHint: true,
            openWorldHint: false,
            idempotentHint: true,
          });
          assert.deepEqual(submitTool.inputSchema.required, [
            "cardId",
            "reviewId",
            "rating",
            "reviewedTimeZone",
          ]);
          assert.equal(submitTool.inputSchema.additionalProperties, false);
          assert.deepEqual(
            (submitTool.inputSchema.properties!.rating as { enum: string[] })
              .enum,
            ratingNames,
          );
          const nextTool = tools.find(
            (entry) => entry.name === "next_review_card",
          )!;
          assert.ok(nextTool.inputSchema.properties?.tags);
          assert.ok(nextTool.inputSchema.properties?.deckId);
          assert.equal(nextTool.inputSchema.additionalProperties, false);

          await tombstoneEveryCard();
          const tagged = await makeCard(["mcp"], "2026-05-01T00:00:00.000Z");
          const question = await client.callTool({
            name: "next_review_card",
            arguments: { workspaceId, tags: ["mcp"] },
          });
          assert.equal(question.isError, undefined);
          assert.match(JSON.stringify(question), new RegExp(tagged.cardId));
          assert.doesNotMatch(JSON.stringify(question), /Secret answer/);
          const answer = await client.callTool({
            name: "reveal_answer",
            arguments: { workspaceId, cardId: tagged.cardId },
          });
          assert.match(JSON.stringify(answer), /Secret answer/);
          for (const invalid of [
            { tags: ["mcp"], deckId: randomUUID() },
            { workspaceId: "invalid" },
          ]) {
            assert.equal(
              (
                await client.callTool({
                  name: "next_review_card",
                  arguments: { workspaceId, ...invalid },
                })
              ).isError,
              true,
            );
          }
          for (const sql of [
            `UPDATE cards SET fsrs_stability = 100 WHERE card_id = '${tagged.cardId}'`,
            "INSERT INTO review_events (rating) VALUES (3)",
          ]) {
            assert.equal(
              (
                await client.callTool({
                  name: "sql_execute",
                  arguments: { workspaceId, sql },
                })
              ).isError,
              true,
            );
          }
          const denied = await client.callTool({
            name: "submit_review",
            arguments: {
              workspaceId: randomUUID(),
              cardId: tagged.cardId,
              reviewId: randomUUID(),
              rating: "Good",
              reviewedTimeZone,
            },
          });
          assert.equal(denied.isError, true);
          assert.doesNotMatch(JSON.stringify(denied), /Secret answer/);
        } finally {
          await client.close();
          await server.close();
        }
      },
    );

    await t.test(
      "authentication, membership, and workspace boundaries apply to every action",
      async () => {
        const card = await makeCard([], "2026-06-01T00:00:00.000Z");
        const submitBody: AgentReviewInput = {
          cardId: card.cardId,
          reviewId: randomUUID(),
          rating: "Good",
          reviewedTimeZone,
        };
        for (const action of ["next", "reveal", "submit"]) {
          const body =
            action === "next"
              ? {}
              : action === "reveal"
                ? { cardId: card.cardId }
                : submitBody;
          assert.equal((await post(action, body, null)).status, 401);
          assert.equal(
            (await post(action, { ...body, workspaceId: randomUUID() })).status,
            404,
          );
        }
        const strangerId = randomUUID();
        await owner.query("INSERT INTO org.user_settings (user_id) VALUES ($1)", [
          strangerId,
        ]);
        try {
          const stranger = await createAgentApiKeyForUser(strangerId, "Stranger");
          assert.equal(
            (await post("submit", submitBody, stranger.apiKey)).status,
            404,
          );
          // Verify RLS separately from the HTTP membership preflight.
          assert.deepEqual(
            await nextReviewCard({ ...actor, userId: strangerId }, allCards),
            { workspaceId, card: null, nextDueAt: null },
          );
        } finally {
          await owner.query(
            "DELETE FROM org.workspaces WHERE workspace_id IN (SELECT workspace_id FROM org.workspace_memberships WHERE user_id = $1)",
            [strangerId],
          );
          await owner.query("DELETE FROM org.user_settings WHERE user_id = $1", [
            strangerId,
          ]);
        }
        await owner.query(
          "DELETE FROM org.workspace_memberships WHERE user_id = $1 AND workspace_id = $2",
          [userId, workspaceId],
        );
        assert.equal((await post("submit", submitBody)).status, 404);
        await owner.query(
          "INSERT INTO org.workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')",
          [workspaceId, userId],
        );
        await owner.query(
          "UPDATE auth.agent_api_keys SET revoked_at = now() WHERE connection_id = $1",
          [connection.connectionId],
        );
        assert.equal((await post("submit", submitBody)).status, 401);
      },
    );
  } finally {
    const cleanup = await owner.connect();
    try {
      await cleanup.query("BEGIN");
      await cleanup.query(
        "DELETE FROM org.workspaces WHERE workspace_id = $1 OR workspace_id IN (SELECT workspace_id FROM org.workspace_memberships WHERE user_id = $2)",
        [workspaceId, userId],
      );
      await cleanup.query("DELETE FROM org.user_settings WHERE user_id = $1", [
        userId,
      ]);
      await cleanup.query("COMMIT");
    } finally {
      cleanup.release();
      await owner.end();
      if (previousAuthMode === undefined) delete process.env.AUTH_MODE;
      else process.env.AUTH_MODE = previousAuthMode;
      resetAuthConfigForTests();
    }
  }
});
