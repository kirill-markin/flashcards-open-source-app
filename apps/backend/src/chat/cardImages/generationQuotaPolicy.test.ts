import assert from "node:assert/strict";
import test from "node:test";
import { decideCardImageJobCaps } from "../../aiTools/cardImageJobs/cost";
import {
  assertGeneratedCardImageGenerationUsageWithinPolicy,
  computeGeneratedCardImageGenerationBudgetRemaining,
} from "./generationBudget";
import {
  cardImageDailyGenerationLimitEnv,
  cardImageMonthlyGenerationLimitEnv,
  readGeneratedCardImageGenerationQuotaPolicy,
} from "./generationQuotaPolicy";
import { GeneratedCardImageGenerationLimitReachedError } from "./providerTypes";

const standalone = { NIBOMO_DEPLOYMENT: "standalone" } as const;
const usage = (daily: number, monthly: number) => ({
  daily: { count: daily, resetsAt: "2026-12-02T00:00:00.000Z" },
  monthly: { count: monthly, resetsAt: "2027-01-01T00:00:00.000Z" },
});

test("unset quotas keep the built-in ceilings everywhere, hosted and self-hosted", () => {
  const builtIn = {
    source: "built_in",
    daily: { kind: "limited", limit: 100 },
    monthly: { kind: "limited", limit: 300 },
    ownKeyMonthlyLimit: 1000,
  };
  assert.deepEqual(readGeneratedCardImageGenerationQuotaPolicy({}), builtIn);
  assert.deepEqual(readGeneratedCardImageGenerationQuotaPolicy({
    ...standalone, [cardImageDailyGenerationLimitEnv]: "", [cardImageMonthlyGenerationLimitEnv]: " ",
  }), builtIn);
});

test("a self-hosted operator sets each platform-key ceiling or explicitly lifts it; own-key stays 1000", () => {
  assert.deepEqual(readGeneratedCardImageGenerationQuotaPolicy({
    ...standalone, [cardImageDailyGenerationLimitEnv]: "500", [cardImageMonthlyGenerationLimitEnv]: "unlimited",
  }), {
    source: "standalone_operator",
    daily: { kind: "limited", limit: 500 },
    monthly: { kind: "unlimited" },
    ownKeyMonthlyLimit: 1000,
  });
});

test("malformed values and any override outside standalone refuse instead of guessing", () => {
  for (const value of ["0", "-1", "1.5", "100001", "Unlimited", "none", "1e3", "08x"]) {
    assert.throws(
      () => readGeneratedCardImageGenerationQuotaPolicy({ ...standalone, [cardImageDailyGenerationLimitEnv]: value }),
      new RegExp(cardImageDailyGenerationLimitEnv),
      value,
    );
  }
  for (const name of [cardImageDailyGenerationLimitEnv, cardImageMonthlyGenerationLimitEnv]) {
    for (const value of ["500", "unlimited"]) {
      assert.throws(
        () => readGeneratedCardImageGenerationQuotaPolicy({ [name]: value }),
        /NIBOMO_DEPLOYMENT=standalone/u,
      );
    }
  }
  // An override beside a deployment value other than unset or "standalone" is refused too.
  assert.throws(
    () => readGeneratedCardImageGenerationQuotaPolicy({ NIBOMO_DEPLOYMENT: "aws", [cardImageDailyGenerationLimitEnv]: "500" }),
    /NIBOMO_DEPLOYMENT/u,
  );
});

test("the provider boundary enforces the same policy: configured, built-in and lifted windows", () => {
  const configured = readGeneratedCardImageGenerationQuotaPolicy({
    ...standalone, [cardImageDailyGenerationLimitEnv]: "5", [cardImageMonthlyGenerationLimitEnv]: "7",
  });
  assert.doesNotThrow(() => assertGeneratedCardImageGenerationUsageWithinPolicy(usage(4, 6), configured));
  assert.throws(
    () => assertGeneratedCardImageGenerationUsageWithinPolicy(usage(5, 6), configured),
    (error) => error instanceof GeneratedCardImageGenerationLimitReachedError
      && error.ceiling === "daily" && error.limit === 5,
  );
  assert.throws(
    () => assertGeneratedCardImageGenerationUsageWithinPolicy(usage(0, 7), configured),
    (error) => error instanceof GeneratedCardImageGenerationLimitReachedError
      && error.ceiling === "monthly" && error.limit === 7,
  );
  const builtIn = readGeneratedCardImageGenerationQuotaPolicy({});
  assert.throws(
    () => assertGeneratedCardImageGenerationUsageWithinPolicy(usage(100, 0), builtIn),
    (error) => error instanceof GeneratedCardImageGenerationLimitReachedError && error.limit === 100,
  );
  const lifted = readGeneratedCardImageGenerationQuotaPolicy({
    ...standalone, [cardImageDailyGenerationLimitEnv]: "unlimited", [cardImageMonthlyGenerationLimitEnv]: "unlimited",
  });
  assert.doesNotThrow(() => assertGeneratedCardImageGenerationUsageWithinPolicy(usage(50_000, 900_000), lifted));
});

test("admission reports a lifted local quota as unlimited, never as a number or unknown", () => {
  const dailyOnly = readGeneratedCardImageGenerationQuotaPolicy({
    ...standalone, [cardImageMonthlyGenerationLimitEnv]: "unlimited",
  });
  assert.deepEqual(computeGeneratedCardImageGenerationBudgetRemaining(usage(40, 9_999), dailyOnly), {
    kind: "limited", remaining: 60, ceiling: "daily", resetsAt: "2026-12-02T00:00:00.000Z",
  });
  const lifted = readGeneratedCardImageGenerationQuotaPolicy({
    ...standalone, [cardImageDailyGenerationLimitEnv]: "unlimited", [cardImageMonthlyGenerationLimitEnv]: "unlimited",
  });
  assert.deepEqual(computeGeneratedCardImageGenerationBudgetRemaining(usage(40, 9_999), lifted), { kind: "unlimited" });
  assert.deepEqual(computeGeneratedCardImageGenerationBudgetRemaining(usage(40, 299), readGeneratedCardImageGenerationQuotaPolicy({})), {
    kind: "limited", remaining: 1, ceiling: "monthly", resetsAt: "2027-01-01T00:00:00.000Z",
  });

  const caps = {
    selectedCards: 1_000, plannedImages: 1_000, maxImages: null, maxUsdMicros: null, perImageUsdMicros: null,
  };
  // No local ceiling: only the per-job card maximum and the caller's own caps still bound the job.
  assert.equal(decideCardImageJobCaps({ ...caps, remainingGenerations: null }), null);
  assert.equal(
    decideCardImageJobCaps({ ...caps, selectedCards: 1_001, remainingGenerations: null })?.code,
    "CARD_IMAGE_JOB_TOO_MANY_CARDS",
  );
  assert.equal(
    decideCardImageJobCaps({ ...caps, maxUsdMicros: 1, remainingGenerations: null })?.code,
    "CARD_IMAGE_JOB_COST_UNKNOWN",
  );
  assert.equal(
    decideCardImageJobCaps({ ...caps, remainingGenerations: 999 })?.code,
    "CARD_IMAGE_JOB_GENERATION_BUDGET_EXCEEDED",
  );
});
