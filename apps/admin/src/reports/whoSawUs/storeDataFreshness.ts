import type { ChartNote } from "../../charts/chartNotes";
import type { WhoSawUsStoreSeriesKey } from "./query";
import { buildFirstNotFinalDate, storeNotFinalDayCounts } from "../../../../backend/src/levelOneReports/storeDataFreshness";
export { getStoreBarFreshness, storeNotFinalDayCounts } from "../../../../backend/src/levelOneReports/storeDataFreshness";

const storeNotFinalChartNoteTexts: Readonly<Record<WhoSawUsStoreSeriesKey, Readonly<{ shortText: string; longText: string }>>> = {
  "app-store": {
    shortText: "App Store not final",
    longText: `Apple data for the last ${storeNotFinalDayCounts["app-store"]} days can still arrive or change. Faded App Store bars from here on are not final.`,
  },
  "google-play": {
    shortText: "Google Play not final",
    longText: `Google posts daily data within 3 to 7 days, so the last ${storeNotFinalDayCounts["google-play"]} days can still arrive or change.`,
  },
};

export function buildStoreNotFinalChartNote(store: WhoSawUsStoreSeriesKey, today: string): ChartNote {
  return { at: buildFirstNotFinalDate(store, today), ...storeNotFinalChartNoteTexts[store] };
}
