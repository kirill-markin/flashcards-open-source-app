import { initializeBackendSentry, wrapBackendHandler } from "../../observability/sentry";
import { runStreakLeaderboardSnapshot } from "./streakLeaderboardSnapshot";

initializeBackendSentry("streak-leaderboard-snapshot");

export const handler = wrapBackendHandler(runStreakLeaderboardSnapshot);
