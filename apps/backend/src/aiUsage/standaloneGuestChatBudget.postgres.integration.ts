import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { transactionWithUserScopeReadOnly, transactionWithWorkspaceScope } from "../database";
import { hashGuestToken } from "../guestAuth/shared";
import { withPostgresIntegrationFixture, type PostgresIntegrationFixture } from "../testSupport/postgresIntegration";
import {
  readStandaloneGuestChatBudgetInExecutor,
  reserveStandaloneGuestChatMessageInExecutor,
  type StandaloneGuestChatReservation,
} from "./standaloneGuestChatBudget";

async function createGuestSession(
  fixture: PostgresIntegrationFixture,
  platform: "web" | "ios",
): Promise<string> {
  const sessionId = randomUUID();
  await fixture.ownerPool.query(
    `INSERT INTO auth.guest_sessions (session_id, session_secret_hash, user_id, platform, purpose)
      VALUES ($1, $2, $3, $4, $5)`,
    [sessionId, hashGuestToken(randomUUID()), fixture.userId, platform, platform === "web" ? "browser_product" : "legacy"],
  );
  return sessionId;
}

async function verifyBudgetDuringOneUtcDay(): Promise<boolean> {
  return withPostgresIntegrationFixture((browser) => withPostgresIntegrationFixture(async (mobile) => {
    const [browserSession, mobileSession] = await Promise.all([
      createGuestSession(browser, "web"),
      createGuestSession(mobile, "ios"),
    ]);
    const limits = { guestMonthlyMessages: 1, sharedDailyMessages: 2 };
    const raceLimits = { ...limits, guestMonthlyMessages: 2 };
    const readBudget = (fixture: PostgresIntegrationFixture, sessionId: string) =>
      transactionWithUserScopeReadOnly(fixture, async (executor) => {
        await executor.query("SET LOCAL TIME ZONE 'America/Los_Angeles'", []);
        return readStandaloneGuestChatBudgetInExecutor(executor, sessionId, limits);
      });

    const readUtcDay = async () => (await browser.ownerPool.query<{ utc_day: string }>(
      "SELECT (statement_timestamp() AT TIME ZONE 'UTC')::DATE::TEXT AS utc_day",
    )).rows[0].utc_day;
    const utcDay = await readUtcDay();
    await browser.ownerPool.query(
      "INSERT INTO ai.standalone_guest_chat_daily_usage (usage_day, used_messages) VALUES ($1::DATE - 1, 10)",
      [utcDay],
    );
    await browser.ownerPool.query(
      `INSERT INTO ai.standalone_guest_chat_monthly_usage (user_id, usage_month, used_messages)
        VALUES ($1, date_trunc('month', $2::DATE::TIMESTAMP)::DATE - INTERVAL '1 month', 10)`,
      [browser.userId, utcDay],
    );
    try {
      const monthStart = new Date(`${utcDay.slice(0, 7)}-01T00:00:00.000Z`);
      const monthEnd = new Date(monthStart);
      monthEnd.setUTCMonth(monthStart.getUTCMonth() + 1);
      const dayEnd = new Date(`${utcDay}T00:00:00.000Z`);
      dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);
      const initialState = {
        monthlyUsedMessages: 0,
        monthlyRemainingMessages: 1,
        sharedDailyRemainingMessages: 2,
        remainingMessages: 1,
        monthStartsAt: monthStart.toISOString(),
        monthEndsAt: monthEnd.toISOString(),
        dayEndsAt: dayEnd.toISOString(),
      };
      assert.deepEqual(await readBudget(browser, browserSession), initialState);
      assert.deepEqual(await readBudget(mobile, mobileSession), initialState);
      await assert.rejects(readBudget(browser, mobileSession), { code: "42501" });
      await assert.rejects(transactionWithWorkspaceScope(browser, (executor) =>
        reserveStandaloneGuestChatMessageInExecutor(executor, mobileSession, limits)), { code: "42501" });

      const rollback = new Error("Synthetic run storage failure");
      await assert.rejects(transactionWithWorkspaceScope(browser, async (executor) => {
        assert.equal(await reserveStandaloneGuestChatMessageInExecutor(executor, browserSession, limits), "reserved");
        const uncommitted = await readStandaloneGuestChatBudgetInExecutor(executor, browserSession, limits);
        assert.equal(uncommitted.monthlyUsedMessages, 1);
        assert.equal(uncommitted.sharedDailyRemainingMessages, 1);
        assert.deepEqual(await readBudget(mobile, mobileSession), initialState);
        throw rollback;
      }), rollback);
      assert.deepEqual(await readBudget(browser, browserSession), initialState);

      await transactionWithWorkspaceScope(browser, async (executor) => {
        await executor.query("SET LOCAL TIME ZONE 'Pacific/Kiritimati'", []);
        assert.equal(await reserveStandaloneGuestChatMessageInExecutor(executor, browserSession, limits), "reserved");
      });
      assert.equal(await transactionWithWorkspaceScope(browser, (executor) =>
        reserveStandaloneGuestChatMessageInExecutor(executor, browserSession, limits)), "guest_monthly_limit");
      assert.deepEqual(await readBudget(mobile, mobileSession), { ...initialState, sharedDailyRemainingMessages: 1 });
      assert.equal((await readBudget(browser, browserSession)).remainingMessages, 0);

      let contender: Promise<PromiseSettledResult<StandaloneGuestChatReservation>[]> | undefined;
      try {
        await transactionWithWorkspaceScope(browser, async (executor) => {
          assert.equal(await reserveStandaloneGuestChatMessageInExecutor(executor, browserSession, raceLimits), "reserved");
          const holder = await executor.query<{ pid: number }>("SELECT pg_catalog.pg_backend_pid() AS pid", []);
          const contenderName = `guest-chat-budget-${randomUUID()}`;
          contender = Promise.allSettled([transactionWithWorkspaceScope(mobile, async (mobileExecutor) => {
            await mobileExecutor.query("SET LOCAL lock_timeout = '5s'", []);
            await mobileExecutor.query("SELECT pg_catalog.set_config('application_name', $1, true)", [contenderName]);
            return reserveStandaloneGuestChatMessageInExecutor(mobileExecutor, mobileSession, raceLimits);
          })]);

          for (let attempt = 0; attempt < 100; attempt += 1) {
            const blocked = await browser.ownerPool.query(
              `SELECT 1 FROM pg_catalog.pg_stat_activity
               WHERE application_name = $1 AND $2 = ANY(pg_catalog.pg_blocking_pids(pid))`,
              [contenderName, holder.rows[0].pid],
            );
            if (blocked.rowCount === 1) return;
            await delay(20);
          }
          assert.fail("Mobile reservation never waited for the browser reservation's daily row lock");
        });
      } finally {
        await contender;
      }
      assert.ok(contender);
      assert.deepEqual(await contender, [{ status: "fulfilled", value: "shared_daily_limit" }]);

      const [browserState, mobileState] = await Promise.all([
        readBudget(browser, browserSession),
        readBudget(mobile, mobileSession),
      ]);
      assert.equal(browserState.monthlyUsedMessages, 2);
      assert.equal(mobileState.monthlyUsedMessages, 0);
      for (const state of [browserState, mobileState]) {
        assert.equal(state.sharedDailyRemainingMessages, 0);
        assert.equal(state.remainingMessages, 0);
      }
      return true;
    } catch (error) {
      if (await readUtcDay() === utcDay) throw error;
      return false;
    } finally {
      await browser.ownerPool.query(
        `DELETE FROM ai.standalone_guest_chat_daily_usage
         WHERE usage_day BETWEEN $1::DATE - 1 AND (statement_timestamp() AT TIME ZONE 'UTC')::DATE`,
        [utcDay],
      );
    }
  }));
}

test("standalone guest chat reserves both UTC counters atomically and reports scoped remaining messages", async () => {
  if (!await verifyBudgetDuringOneUtcDay()) {
    assert.equal(await verifyBudgetDuringOneUtcDay(), true, "UTC day rolled over again during the fresh fixture");
  }
});
