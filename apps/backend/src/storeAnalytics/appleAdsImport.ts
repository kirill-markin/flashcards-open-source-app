import { z } from "zod";
import { loadPlainTextSecret } from "../aws/secrets";
import { unsafeTransaction } from "../database/unsafe";
import { AppleAdsClient, appleAdsCredentials, appleAdsId } from "./appleAdsClient";

const spend = z.object({ amount: z.string().regex(/^[0-9]+(\.[0-9]+)?$/), currency: z.literal("USD") });
const count = z.int().nonnegative();
const delivery = { localSpend: spend, impressions: count, taps: count, tapInstalls: count };
const country = z.string().regex(/^[A-Z]{2}$/);
const dailyReport = z.object({
  metadata: z.looseObject({ adAccountId: appleAdsId, countryOrRegion: country.nullish() }),
  granularMetrics: z.array(z.looseObject({
    date: z.iso.date(), countryOrRegion: country.nullish(), ...delivery,
    tapNewDownloads: count.nullish(), tapRedownloads: count.nullish(), totalInstalls: count.nullish(),
  })).nonempty(),
});
const keyword = z.object({ id: appleAdsId, text: z.string().min(1), matchType: z.enum(["EXACT", "BROAD"]) });
const searchTerm = z.object({
  searchTermText: z.string().min(1), searchTermSource: z.enum(["AUTO", "TARGETED"]),
  keyword: z.object({ id: appleAdsId }).nullish(),
});
const groupSettings = z.object({
  id: appleAdsId, campaignId: appleAdsId, adAccountId: appleAdsId,
  automatedKeywordsOptIn: z.boolean(), modificationTime: z.string().nullish(),
});
const weeklyReport = z.looseObject({
  week: z.iso.date().refine(day => new Date(day).getUTCDay() === 0, "Expected a Sunday"),
  promotedObjectId: appleAdsId, adAccountId: appleAdsId,
  countryOrRegion: country, searchTerm: z.string().min(1),
  ...delivery, pctLowVolumeImpressions: z.int().min(0).max(100),
});
type GroupObservation = z.infer<typeof groupSettings> & { observedAt: string };
type Window = Readonly<{ start: string; end: string }>;
type Account = Readonly<{ adAccountId: string; appId: string }>;
type Row = Readonly<{
  kind: "campaigns" | "adgroups" | "ads" | "keywords" | "searchterms" | "low_volume";
  day: string;
  campaign: string | null;
  metadata: object;
  metrics: object;
}>;

function dailyQuery(range: Window, campaign: string | null): object {
  return {
    filters: campaign === null ? [] : [{ field: "campaignId", operator: "EQUALS", value: campaign }],
    groupBy: ["countryOrRegion"],
    timeRange: { ...range, granularity: "DAILY", timeZone: "ORTZ" },
  };
}

function createUniquenessCheck(): (row: Row, storefront: string, dimensions: readonly string[]) => void {
  const seen = new Set<string>();
  return ({ kind, day, campaign }, storefront, dimensions) => {
    const key = JSON.stringify([kind, day, campaign, storefront, ...dimensions]);
    if (seen.has(key)) throw new Error(`Duplicate Apple Ads report row: ${key}`);
    seen.add(key);
  };
}

async function dailyRows(client: AppleAdsClient, account: Account, range: Window): Promise<{
  rows: Row[]; settings: GroupObservation[];
}> {
  const rows: Row[] = [];
  const checkUnique = createUniquenessCheck();
  const campaigns = new Set<string>();
  const groups = new Map<string, string>();

  function normalize(
    kind: Row["kind"], campaign: string, report: z.infer<typeof dailyReport>, dimensions: string[],
  ): Row[] {
    // The report may also echo the current opt-in. Only the timestamped GET is a settings observation.
    const { automatedKeywordsOptIn, ...metadata } = report.metadata;
    return report.granularMetrics.map(metrics => {
      const storefront = metrics.countryOrRegion ?? metadata.countryOrRegion;
      if (!storefront || (metadata.countryOrRegion && metadata.countryOrRegion !== storefront)) {
        throw new Error(`Missing or inconsistent Apple Ads country for ${kind} ${campaign} on ${metrics.date}`);
      }
      const row = { kind, day: metrics.date, campaign, metadata, metrics: { ...metrics, countryOrRegion: storefront } };
      checkUnique(row, storefront, dimensions);
      return row;
    });
  }

  for await (const raw of client.rows("reports/apps/campaigns/query", dailyQuery(range, null))) {
    const report = dailyReport.parse(raw);
    const { metadata } = report;
    if (metadata.adAccountId !== account.adAccountId) throw new Error("Unexpected Apple Ads account");
    const campaign = appleAdsId.parse(metadata.id);
    // Pagination covers the whole account. An overlap on another app can displace our rows.
    const normalized = normalize("campaigns", campaign, report, []);
    if (appleAdsId.parse(metadata.promotedObjectId) !== account.appId) continue;
    campaigns.add(campaign);
    rows.push(...normalized);
  }
  for (const campaign of campaigns) {
    for (const kind of ["adgroups", "ads", "keywords", "searchterms"] as const) {
      for await (const raw of client.rows(`reports/apps/${kind}/query`, dailyQuery(range, campaign))) {
        const report = dailyReport.parse(raw);
        const { metadata } = report;
        if (metadata.adAccountId !== account.adAccountId || appleAdsId.parse(metadata.campaignId) !== campaign) {
          throw new Error(`Unexpected Apple Ads ${kind} scope for campaign ${campaign}`);
        }
        const groupId = appleAdsId.parse(kind === "adgroups" ? metadata.id : metadata.adGroupId);
        if (groups.has(groupId) && groups.get(groupId) !== campaign) {
          throw new Error(`Conflicting campaigns for Apple Ads group ${groupId}`);
        }
        groups.set(groupId, campaign);
        const dimensions = [groupId];
        if (kind === "searchterms") {
          const term = searchTerm.parse(metadata);
          if (term.searchTermSource === "TARGETED" && !term.keyword) {
            throw new Error(`Missing keyword for targeted Apple Ads search term in group ${groupId}`);
          }
          dimensions.push(term.searchTermSource, term.searchTermText, term.keyword?.id ?? "");
        } else if (kind === "keywords" || kind === "ads") {
          dimensions.push(kind === "keywords" ? keyword.parse(metadata).id : appleAdsId.parse(metadata.id));
        }
        rows.push(...normalize(kind, campaign, report, dimensions));
      }
    }
  }
  const settings: GroupObservation[] = [];
  for (const [id, campaign] of groups) {
    const group = groupSettings.parse(await client.get("adgroups/" + id));
    if (group.id !== id || group.campaignId !== campaign || group.adAccountId !== account.adAccountId) {
      throw new Error(`Unexpected Apple Ads group for campaign ${campaign}, group ${id}`);
    }
    settings.push({ ...group, observedAt: new Date().toISOString() });
  }
  return { rows, settings };
}

async function weeklyRows(client: AppleAdsClient, account: Account, range: Window): Promise<Row[]> {
  const rows: Row[] = [];
  const checkUnique = createUniquenessCheck();
  for await (const raw of client.rows("insights/apps/searchterm-low-volume/query", {
    fields: ["taps", "ttr", "tapInstalls", "tapInstallRate", "cpt", "tapInstallCPI"],
    filters: [{ field: "promotedObjectId", operator: "IN", value: [account.appId] }],
    timeRange: { ...range, granularity: "WEEKLY_SUN_SAT" },
  })) {
    const { week, promotedObjectId, adAccountId, countryOrRegion, searchTerm, ...metrics } = weeklyReport.parse(raw);
    if (promotedObjectId !== account.appId || adAccountId !== account.adAccountId) {
      throw new Error("Unexpected Apple Ads low volume scope");
    }
    const row: Row = { kind: "low_volume", day: week, campaign: null, metadata: { countryOrRegion, searchTerm }, metrics };
    checkUnique(row, countryOrRegion, [searchTerm]);
    rows.push(row);
  }
  return rows;
}

type Batch =
  | { kind: "daily"; rows: Row[]; settings: GroupObservation[] }
  | { kind: "low_volume"; rows: Row[]; settings: null };

async function replace(account: Account, range: Window, batch: Batch, signal: AbortSignal): Promise<void> {
  const { kind, rows, settings } = batch;
  if (rows.some(row => row.day < range.start || row.day > range.end)) {
    throw new Error(`Apple Ads returned dates outside ${range.start}–${range.end}`);
  }
  await unsafeTransaction(async executor => {
    signal.throwIfAborted();
    const params = [account.adAccountId, account.appId, kind, range.start, range.end];
    await executor.query(`DELETE FROM store_analytics.apple_ads_reports
      WHERE ad_account_id = $1 AND app_id = $2 AND (report_kind = 'low_volume') = ($3 = 'low_volume')
        AND report_date BETWEEN $4 AND $5`, params);
    for (let index = 0; index < rows.length; index += 1000) {
      signal.throwIfAborted();
      await executor.query(`INSERT INTO store_analytics.apple_ads_reports
          (ad_account_id, app_id, report_kind, report_date, campaign_id, metadata, metrics)
        SELECT $1, $2, kind, day, campaign, metadata, metrics
        FROM jsonb_to_recordset($3::jsonb) AS records(kind text, day date, campaign bigint, metadata jsonb, metrics jsonb)`,
      [account.adAccountId, account.appId, JSON.stringify(rows.slice(index, index + 1000))]);
    }
    await executor.query(`INSERT INTO store_analytics.apple_ads_imports
      (ad_account_id, app_id, report_kind, date_from, date_to, row_count, ad_group_settings)
      VALUES ($1, $2, $3, $4, $5, $6, $7)`, [...params, rows.length, settings === null ? null : JSON.stringify(settings)]);
    signal.throwIfAborted();
  });
}

export async function importAppleAds(signal: AbortSignal): Promise<{ configured: boolean; rows: number }> {
  const secretId = process.env.APPLE_ADS_SECRET_ID;
  if (!secretId) throw new Error("Missing APPLE_ADS_SECRET_ID");
  const secret = await loadPlainTextSecret(secretId);
  // JSON.parse can echo part of an invalid private key in its error message.
  let decoded: unknown;
  try {
    decoded = JSON.parse(secret);
  } catch {
    throw new Error("Apple Ads credentials must contain a JSON object");
  }
  const credentials = appleAdsCredentials.parse(decoded);
  const client = await AppleAdsClient.connect(credentials, signal);
  const today = new Date();
  const day = (offset: number): string => new Date(today.getTime() - offset * 86_400_000).toISOString().slice(0, 10);
  const daily = { start: day(35), end: day(0) };
  const { rows, settings } = await dailyRows(client, credentials, daily);
  await replace(credentials, daily, { kind: "daily", rows, settings }, signal);
  const sunday = today.getUTCDay();
  const weekly = { start: day(sunday + 28), end: day(sunday + 1) };
  const terms = await weeklyRows(client, credentials, weekly);
  await replace(credentials, weekly, { kind: "low_volume", rows: terms, settings: null }, signal);
  return { configured: true, rows: rows.length + terms.length };
}
