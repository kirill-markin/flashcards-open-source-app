import type { ChartNote } from "../../charts/chartNotes";
import { engagedRuleSwitchInstant } from "../../../../backend/src/levelOneReports/engagedVisitorsSql";
import { webDataStartedAtUtc } from "../../../../backend/src/levelOneReports/whoSawUs";
export * from "../../../../backend/src/levelOneReports/engagedVisitorsSql";

export const engagedRuleSwitchLabel = `${engagedRuleSwitchInstant.slice(0, 10)} ${engagedRuleSwitchInstant.slice(11, 16)} UTC`;

export const webEngagedChartNotes: ReadonlyArray<ChartNote> = [
  {
    at: webDataStartedAtUtc,
    shortText: "Web data starts",
    longText: "We started collecting website visits in our analytics around 15:44 UTC on 2026-09-22. That day is partial, and there is no web data before it.",
  },
  {
    at: engagedRuleSwitchInstant,
    shortText: "Engaged rule changes",
    longText: `Before ${engagedRuleSwitchLabel}, any two site events of a visitor's day counted as engaged, automatic ones such as a shown app button or cookie prompt included, as a looser stand-in because the site did not send page reads yet. From here only a second page view or a real site action counts, including a 10+ second page read with a scroll, click or key press.`,
  },
  {
    at: "2026-12-06T09:21:30.343Z",
    shortText: "FSRS guide shared on X",
    longText: "あめあられ (@AMeararEX) shared the Japanese Anki FSRS settings guide on X. Referrals began about three minutes later and drove the spike in engaged web visitors.",
    sourceUrl: "https://x.com/AMeararEX/status/2129506507419226237",
  },
];
