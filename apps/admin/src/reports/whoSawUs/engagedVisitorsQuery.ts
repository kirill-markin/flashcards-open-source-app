import { engagedRuleSwitchInstant } from "../../../../backend/src/levelOneReports/engagedVisitorsSql";
export * from "../../../../backend/src/levelOneReports/engagedVisitorsSql";

export const engagedRuleSwitchLabel = `${engagedRuleSwitchInstant.slice(0, 10)} ${engagedRuleSwitchInstant.slice(11, 16)} UTC`;
