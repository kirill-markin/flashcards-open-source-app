import type { ChartNote } from "../../charts/chartNotes";
import { engagedRuleSwitchInstant } from "../../../../backend/src/levelOneReports/engagedVisitorsSql";
export * from "../../../../backend/src/levelOneReports/engagedVisitorsSql";

export const engagedRuleSwitchLabel = `${engagedRuleSwitchInstant.slice(0, 10)} ${engagedRuleSwitchInstant.slice(11, 16)} UTC`;

export const pageReadEngagementChartNote: ChartNote = {
  at: engagedRuleSwitchInstant,
  shortText: "Engaged rule changes",
  longText: `Before ${engagedRuleSwitchLabel}, any two site events of a visitor's day counted as engaged, automatic ones such as a shown app button or cookie prompt included, as a looser stand-in because the site did not send page reads yet. From here only a second page view or a real site action counts, including a 10+ second page read with a scroll, click or key press.`,
};
