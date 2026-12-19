export const USAGE_LIMITS_TOOL_NAME = "get_usage_limits";

export const USAGE_LIMITS_TOOL_DESCRIPTION =
  "Plan and chat usage. Use limits.aiMonthlyMessages per UTC month (null means unlimited) regardless of tierRank. Self-hosted guests and browser guest trials use separate budgets. MCP excluded. Tokens unlimited.";

export const USAGE_LIMITS_RESULT_INSTRUCTIONS =
  "Show entitlement.tierDisplayName to the user. entitlement.tier is the stable ID. entitlement.tierRank governs styles. "
  + "entitlement.ownsStyles identifies a separate one-time purchase. entitlement.hasPremiumAi identifies hosted Premium AI access. Self-hosted AI depends on server configuration. "
  + "entitlement.limits.aiMonthlyMessages is the configured monthly in-app chat limit for this accountKind. "
  + "Each turn counts once in usage.usedMessages regardless of model or tool calls. MCP, dictation, card images, suggestions and usage.ownKeyMessages on the user's own key are excluded. "
  + "If aiMonthlyMessages and usage.remainingMessages are both null, report the monthly allowance as uncapped. Otherwise usage.remainingMessages shows the remaining monthly allowance. "
  + "Self-hosted guest chat and browser guest trials use separate budgets. Never infer access to either from monthly figures, even when they show zero. "
  + "usage.usedWeightedTokens counts platform-key input tokens once and output tokens usage.weightedOutputTokenMultiplier times. Tokens are uncapped, so aiMonthlyWeightedTokens and remainingWeightedTokens are always null. "
  + "usage.monthStartsAt and usage.monthEndsAt bound the UTC calendar month. The allowance resets at usage.monthEndsAt.";
