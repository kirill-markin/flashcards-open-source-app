import { initializeBackendSentry, wrapBackendHandler } from "../../observability/sentry";
import { runCommunityLeaderboardSnapshot } from "./communityLeaderboardSnapshot";

initializeBackendSentry("community-leaderboard-snapshot");

export const handler = wrapBackendHandler(runCommunityLeaderboardSnapshot);
