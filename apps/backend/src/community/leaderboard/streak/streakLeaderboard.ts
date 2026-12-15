import {
  applyUserDatabaseScopeInExecutor,
  type DatabaseExecutor,
} from "../../../database";
import { unsafeTransaction } from "../../../database/unsafe";
import type { AuthTransport } from "../../../auth";
import {
  createAnonymousDisplayName,
  ensurePublicProfileForCurrentUserInExecutor,
} from "../../publicProfiles";
import { getAnonymousDisplayNameWordPools } from "../../anonymousDisplayNames";
import { resolveLeaderboardMetricLocale, type LeaderboardMetricLocale } from "../metricLocale";
import { STREAK_LEADERBOARD_SNAPSHOT_METRIC_VERSION } from "./streakLeaderboardSnapshots";

/**
 * Client-facing streak leaderboard read.
 *
 * The daily job writes tie-neutral base orderings into
 * community.streak_leaderboard_snapshots / _entries. This module derives the
 * viewer-perspective ranking, compact row list, and locale-derived anonymous
 * names at read time. Privacy contract: only opaque public_profile_ids and
 * display names leave this module. Internal user ids, emails, raw dates beyond
 * the public snapshot date, and base_sort_position are never serialized.
 */

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
const DAILY_REFRESH_UTC_HOUR = 12;

const STREAK_LEADERBOARD_VIEWER_DISPLAY_NAME = "You" as const;

export const STREAK_LEADERBOARD_STATUSES = [
  "ready",
  "linked_account_required",
  "participation_disabled",
  "snapshot_unavailable",
] as const;

export type StreakLeaderboardStatus = (typeof STREAK_LEADERBOARD_STATUSES)[number];
export type StreakLeaderboardNonReadyStatus = Exclude<StreakLeaderboardStatus, "ready">;

export const STREAK_LEADERBOARD_ROW_KINDS = [
  "top",
  "neighbor",
  "viewer",
  "gap",
] as const;

export type StreakLeaderboardRowKind = (typeof STREAK_LEADERBOARD_ROW_KINDS)[number];

export type StreakLeaderboardMetric = Readonly<{
  metricVersion: typeof STREAK_LEADERBOARD_SNAPSHOT_METRIC_VERSION;
  title: string;
  description: string;
}>;

export type StreakLeaderboardViewer = Readonly<{
  publicProfileId: string;
  displayName: typeof STREAK_LEADERBOARD_VIEWER_DISPLAY_NAME;
  rank: number;
  streakDays: number;
}>;

export type StreakLeaderboardParticipantRow = Readonly<{
  kind: "top" | "neighbor" | "viewer";
  publicProfileId: string;
  anonymousDisplayName: string;
  friendDisplayName?: string;
  streakDays: number;
  rank: number;
}>;

export type StreakLeaderboardGapRow = Readonly<{
  kind: "gap";
}>;

export type StreakLeaderboardRow = StreakLeaderboardParticipantRow | StreakLeaderboardGapRow;

export type StreakLeaderboardRankingRow = Readonly<{
  kind: "participant" | "viewer";
  publicProfileId: string;
  anonymousDisplayName: string;
  friendDisplayName?: string;
  streakDays: number;
  rank: number;
}>;

export type StreakLeaderboardReady = Readonly<{
  status: "ready";
  metric: StreakLeaderboardMetric;
  snapshotId: string;
  snapshotGeneratedAt: string;
  asOfUtcDate: string;
  nextRefreshAfter: string;
  participantCount: number;
  viewer: StreakLeaderboardViewer;
  rows: ReadonlyArray<StreakLeaderboardRow>;
  rankingRows: ReadonlyArray<StreakLeaderboardRankingRow>;
}>;

export type StreakLeaderboardNonReady = Readonly<{
  status: StreakLeaderboardNonReadyStatus;
  metric: StreakLeaderboardMetric;
}>;

export type StreakLeaderboard = StreakLeaderboardReady | StreakLeaderboardNonReady;

export type StreakLeaderboardRequest = Readonly<{
  userId: string;
  transport: AuthTransport;
  localeHint: string;
}>;

type StreakLeaderboardMetricCopy = Readonly<{
  title: string;
  description: string;
}>;

const STREAK_LEADERBOARD_METRIC_COPY_BY_LOCALE: Readonly<
  Record<LeaderboardMetricLocale, StreakLeaderboardMetricCopy>
> = {
  en: {
    title: "Current streak days",
    description: "Your streak grows once per local day with at least one card review rated Again, Hard, Good, or Easy in Review or Practice. Later doesn’t count. The public ranking uses a daily snapshot and may lag behind your profile.",
  },
  ar: {
    title: "أيام السلسلة الحالية",
    description: "أي تقييم لبطاقة في وضع «مراجعة» أو «تدريب» يضيف يومًا إلى سلسلتك مرة واحدة في اليوم بتوقيتك المحلي. اختيار «لاحقًا» وحده لا يُحتسب. يُحدَّث الترتيب العام يوميًا وقد يتأخر عن السلسلة في ملفك الشخصي.",
  },
  "zh-Hans": {
    title: "当前连续天数",
    description: "在“复习”或“练习”中，任何评分都能让连续天数增加一天。按当地时间，每天只计一次。只选“稍后”不算。公开排名每天更新一次，可能还没反映个人资料中的最新连续天数。",
  },
  "zh-Hant": {
    title: "目前連續天數",
    description: "在「複習」或「練習」中，任何評分都能讓連續天數增加一天。依你所在的時區，每天只計一次。只選「稍後」不算。公開排名每天更新一次，可能尚未反映個人檔案中的最新連續天數。",
  },
  fr: {
    title: "Jours de série actuels",
    description: "Toute note en mode Révision ou Entraînement prolonge votre série une seule fois par jour, selon votre fuseau horaire. « Plus tard » ne compte pas. Le classement public, actualisé chaque jour, peut avoir du retard sur votre profil.",
  },
  de: {
    title: "Aktuelle Serien-Tage",
    description: "Jede Bewertung in „Wiederholen“ oder „Üben“ zählt für deine Serie, aber nur einmal pro Tag in deiner Zeitzone. „Später“ zählt nicht. Die öffentliche Rangliste wird täglich aktualisiert und kann hinter der Serie in deinem Profil zurückliegen.",
  },
  hi: {
    title: "मौजूदा स्ट्रीक दिन",
    description: "रिव्यू या अभ्यास में कोई भी रेटिंग देने से आपकी स्ट्रीक स्थानीय समय के हिसाब से दिन में एक बार बढ़ती है। सिर्फ़ ‘बाद में’ चुनना नहीं गिना जाता। सार्वजनिक रैंकिंग रोज़ अपडेट होती है और आपकी प्रोफ़ाइल की स्ट्रीक से पीछे रह सकती है।",
  },
  ja: {
    title: "現在の連続日数",
    description: "「復習」か「練習」でどの評価を選んでも、現地時間で1日1回だけ連続日数が増えます。「後で」を選ぶだけでは増えません。公開ランキングは毎日更新されるため、プロフィールの連続日数が反映されるまでに時間がかかることがあります。",
  },
  ms: {
    title: "Bilangan hari berturut-turut semasa",
    description: "Apa-apa penilaian kad dalam mod “Ulang” atau “Latihan” menambah rekod hari berturut-turut anda sekali sahaja sehari mengikut zon waktu anda. Memilih “Kemudian” sahaja tidak dikira. Kedudukan awam dikemas kini setiap hari dan mungkin belum mencerminkan rekod terkini dalam profil anda.",
  },
  or: {
    title: "ବର୍ତ୍ତମାନର ଲଗାତାର ଦିନ ସଂଖ୍ୟା",
    description: "‘ପୁନରାବୃତ୍ତି’ କିମ୍ବା ‘ଅଭ୍ୟାସ’ରେ କାର୍ଡକୁ ଯେକୌଣସି ମୂଲ୍ୟାୟନ ଦେଲେ ଲଗାତାର ଦିନ ସଂଖ୍ୟା ବଢ଼େ। ଆପଣଙ୍କ ସ୍ଥାନୀୟ ସମୟ ଅନୁସାରେ ଦିନକୁ ଥରେ ମାତ୍ର ଗଣାଯାଏ। କେବଳ ‘ପରେ’ ବାଛିଲେ ଗଣାଯାଏ ନାହିଁ। ସାର୍ବଜନୀନ ତାଲିକା ପ୍ରତିଦିନ ଅପଡେଟ୍ ହୁଏ। ଆପଣଙ୍କ ପ୍ରୋଫାଇଲର ସଦ୍ୟତମ ଦିନ ସଂଖ୍ୟା ଏଥିରେ ବିଳମ୍ବରେ ଦେଖାଯାଇପାରେ।",
  },
  pt: {
    title: "Dias de sequência atual",
    description: "Qualquer avaliação em Revisar ou Praticar aumenta sua sequência uma vez por dia, no seu fuso horário. Só escolher “Depois” não conta. O ranking público é atualizado diariamente e pode ficar atrás da sequência do seu perfil.",
  },
  "pt-PT": {
    title: "Dias da sequência atual",
    description: "Qualquer avaliação em «Rever» ou «Praticar» prolonga a tua sequência uma só vez por dia, no teu fuso horário. Escolher apenas «Mais tarde» não conta. O ranking público é atualizado diariamente e pode não refletir logo a sequência do teu perfil.",
  },
  ru: {
    title: "Текущая серия в днях",
    description: "Любая оценка в режиме «Повторение» или «Практика» продлевает серию один раз в день по местному времени. «Позже» не считается. Публичный рейтинг обновляется раз в сутки и может отставать от серии в профиле.",
  },
  "es-MX": {
    title: "Días de racha actual",
    description: "Cualquier calificación en Repasar o Practicar aumenta tu racha una sola vez al día, según tu zona horaria. Elegir «Más tarde» no cuenta. La clasificación pública se actualiza a diario y puede tardar en reflejar la racha de tu perfil.",
  },
  "es-ES": {
    title: "Días de racha actual",
    description: "Cualquier valoración en Repasar o Practicar alarga tu racha una sola vez al día, según tu zona horaria. Elegir «Más tarde» no cuenta. La clasificación pública se actualiza a diario y puede tardar en reflejar la racha de tu perfil.",
  },
};

type StreakLeaderboardSnapshotEntry = Readonly<{
  publicProfileId: string;
  streakDays: number;
  baseSortPosition: number;
}>;

type StreakLeaderboardSnapshotHeader = Readonly<{
  snapshotId: string;
  generatedAt: string;
  asOfUtcDate: string;
}>;

type RankedParticipant = Readonly<{
  publicProfileId: string;
  streakDays: number;
  rank: number;
  isViewer: boolean;
}>;

type ViewerPerspectiveRanking = Readonly<{
  ranked: ReadonlyArray<RankedParticipant>;
  viewerRank: number;
  viewerStreakDays: number;
}>;

type StreakLeaderboardSnapshotHeaderRow = Readonly<{
  snapshot_id: string;
  generated_at: Date | string;
  as_of_utc_date: Date | string;
}>;

type StreakLeaderboardSnapshotEntryRow = Readonly<{
  public_profile_id: string;
  streak_days: number | string;
  base_sort_position: number | string;
}>;

type StreakLeaderboardFriendDisplayNameRow = Readonly<{
  friend_public_profile_id: string;
  friend_display_name: string;
}>;

function resolveStreakLeaderboardMetric(localeHint: string): StreakLeaderboardMetric {
  const copy = STREAK_LEADERBOARD_METRIC_COPY_BY_LOCALE[resolveLeaderboardMetricLocale(localeHint)];
  return {
    metricVersion: STREAK_LEADERBOARD_SNAPSHOT_METRIC_VERSION,
    title: copy.title,
    description: copy.description,
  };
}

function buildNonReadyStreakLeaderboard(
  status: StreakLeaderboardNonReadyStatus,
  localeHint: string,
): StreakLeaderboardNonReady {
  return {
    status,
    metric: resolveStreakLeaderboardMetric(localeHint),
  };
}

function assertStreakLeaderboardReadTransport(transport: AuthTransport): void {
  if (transport !== "session" && transport !== "bearer" && transport !== "none") {
    throw new Error(
      `Streak leaderboard read requires a signed-in human transport, received ${transport}.`,
    );
  }
}

function normalizeTimestamp(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid streak leaderboard snapshot timestamp: ${String(value)}`);
  }

  return date.toISOString();
}

function normalizeUtcDate(value: Date | string): string {
  const utcDate = value instanceof Date ? value.toISOString().slice(0, 10) : value;
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(utcDate)) {
    throw new Error(`Invalid streak leaderboard UTC date: ${String(value)}`);
  }

  const parsed = new Date(`${utcDate}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== utcDate) {
    throw new Error(`Invalid streak leaderboard UTC date: ${String(value)}`);
  }

  return utcDate;
}

function normalizeNonNegativeInteger(value: number | string, field: string): number {
  const parsed = typeof value === "number" ? value : Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid non-negative integer for ${field}: ${String(value)}`);
  }

  return parsed;
}

function normalizePositiveInteger(value: number | string, field: string): number {
  const parsed = typeof value === "number" ? value : Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid positive integer for ${field}: ${String(value)}`);
  }

  return parsed;
}

function normalizeFriendDisplayName(value: string, publicProfileId: string): string {
  const displayNameLength = Array.from(value.trim()).length;
  if (displayNameLength < 1 || displayNameLength > 30 || /[\u0000-\u001F\u007F]/u.test(value)) {
    throw new Error(`Invalid friend display name for public profile ${publicProfileId}.`);
  }

  return value;
}

function computeNextRefreshAfter(generatedAt: string): string {
  const generatedAtDate = new Date(generatedAt);
  if (Number.isNaN(generatedAtDate.getTime())) {
    throw new Error(`Invalid streak leaderboard snapshot generatedAt: ${generatedAt}`);
  }

  const sameDayRefresh = Date.UTC(
    generatedAtDate.getUTCFullYear(),
    generatedAtDate.getUTCMonth(),
    generatedAtDate.getUTCDate(),
    DAILY_REFRESH_UTC_HOUR,
    0,
    0,
    0,
  );
  const nextRefresh = sameDayRefresh > generatedAtDate.getTime()
    ? sameDayRefresh
    : sameDayRefresh + MILLISECONDS_PER_DAY;

  return new Date(nextRefresh).toISOString();
}

/**
 * The streak leaderboard favors the viewer inside ties: equal-streak non-viewers
 * keep their stored base order, but the viewer is inserted before every other
 * participant with the same streakDays value.
 */
function findViewerInsertionIndex(
  others: ReadonlyArray<StreakLeaderboardSnapshotEntry>,
  viewerStreakDays: number,
): number {
  const index = others.findIndex((entry) => entry.streakDays <= viewerStreakDays);
  return index === -1 ? others.length : index;
}

function buildViewerPerspectiveRanking(
  entries: ReadonlyArray<StreakLeaderboardSnapshotEntry>,
  viewerPublicProfileId: string,
): ViewerPerspectiveRanking {
  const viewerEntry = entries.find((entry) => entry.publicProfileId === viewerPublicProfileId) ?? null;
  const viewerStreakDays = viewerEntry === null ? 0 : viewerEntry.streakDays;
  const others = entries
    .filter((entry) => entry.publicProfileId !== viewerPublicProfileId)
    .sort((left, right) => left.baseSortPosition - right.baseSortPosition);

  const viewerInsertionIndex = findViewerInsertionIndex(others, viewerStreakDays);
  const ordered: Array<Readonly<{ publicProfileId: string; streakDays: number; isViewer: boolean }>> = [];
  others.forEach((entry, index) => {
    if (index === viewerInsertionIndex) {
      ordered.push({ publicProfileId: viewerPublicProfileId, streakDays: viewerStreakDays, isViewer: true });
    }

    ordered.push({
      publicProfileId: entry.publicProfileId,
      streakDays: entry.streakDays,
      isViewer: false,
    });
  });
  if (viewerInsertionIndex === others.length) {
    ordered.push({ publicProfileId: viewerPublicProfileId, streakDays: viewerStreakDays, isViewer: true });
  }

  const ranked: ReadonlyArray<RankedParticipant> = ordered.map((participant, index) => ({
    ...participant,
    rank: index + 1,
  }));
  const viewerRank = ranked.find((participant) => participant.isViewer)?.rank ?? ranked.length;

  return { ranked, viewerRank, viewerStreakDays };
}

function buildParticipantRow(
  participant: RankedParticipant,
  topRowCount: number,
  resolveName: (publicProfileId: string) => string,
  friendDisplayNamesByPublicProfileId: ReadonlyMap<string, string>,
): StreakLeaderboardParticipantRow {
  const kind: "top" | "neighbor" | "viewer" = participant.isViewer
    ? "viewer"
    : participant.rank <= topRowCount
      ? "top"
      : "neighbor";
  const friendDisplayName = friendDisplayNamesByPublicProfileId.get(participant.publicProfileId);

  return {
    kind,
    publicProfileId: participant.publicProfileId,
    anonymousDisplayName: resolveName(participant.publicProfileId),
    ...(friendDisplayName === undefined ? {} : { friendDisplayName }),
    streakDays: participant.streakDays,
    rank: participant.rank,
  };
}

function buildRankingRow(
  participant: RankedParticipant,
  resolveName: (publicProfileId: string) => string,
  friendDisplayNamesByPublicProfileId: ReadonlyMap<string, string>,
): StreakLeaderboardRankingRow {
  const friendDisplayName = friendDisplayNamesByPublicProfileId.get(participant.publicProfileId);

  return {
    kind: participant.isViewer ? "viewer" : "participant",
    publicProfileId: participant.publicProfileId,
    anonymousDisplayName: resolveName(participant.publicProfileId),
    ...(friendDisplayName === undefined ? {} : { friendDisplayName }),
    streakDays: participant.streakDays,
    rank: participant.rank,
  };
}

function buildRankingRows(
  ranked: ReadonlyArray<RankedParticipant>,
  resolveName: (publicProfileId: string) => string,
  friendDisplayNamesByPublicProfileId: ReadonlyMap<string, string>,
): ReadonlyArray<StreakLeaderboardRankingRow> {
  return ranked.map((participant) => (
    buildRankingRow(participant, resolveName, friendDisplayNamesByPublicProfileId)
  ));
}

function buildCompactRows(
  ranked: ReadonlyArray<RankedParticipant>,
  viewerRank: number,
  resolveName: (publicProfileId: string) => string,
  friendDisplayNamesByPublicProfileId: ReadonlyMap<string, string>,
): ReadonlyArray<StreakLeaderboardRow> {
  const total = ranked.length;
  const topRowCount = Math.min(3, total);

  const shownRanks = new Set<number>();
  for (let rank = 1; rank <= topRowCount; rank += 1) {
    shownRanks.add(rank);
  }
  if (viewerRank > topRowCount) {
    for (const candidate of [viewerRank - 1, viewerRank, viewerRank + 1]) {
      if (candidate >= 1 && candidate <= total) {
        shownRanks.add(candidate);
      }
    }
  } else if (viewerRank === topRowCount && viewerRank < total) {
    shownRanks.add(viewerRank + 1);
  }
  if (total > topRowCount) {
    shownRanks.add(total);
  }
  for (const participant of ranked) {
    if (friendDisplayNamesByPublicProfileId.has(participant.publicProfileId)) {
      shownRanks.add(participant.rank);
    }
  }

  const orderedRanks = [...shownRanks].sort((left, right) => left - right);
  const rows: Array<StreakLeaderboardRow> = [];
  let previousRank = 0;
  for (const rank of orderedRanks) {
    if (previousRank !== 0 && rank > previousRank + 1) {
      rows.push({ kind: "gap" });
    }

    const participant = ranked[rank - 1];
    if (participant === undefined) {
      throw new Error(`Missing ranked streak participant for rank ${rank}.`);
    }

    rows.push(buildParticipantRow(participant, topRowCount, resolveName, friendDisplayNamesByPublicProfileId));
    previousRank = rank;
  }

  if (previousRank < total) {
    rows.push({ kind: "gap" });
  }

  return rows;
}

function buildReadyStreakLeaderboard(
  header: StreakLeaderboardSnapshotHeader,
  entries: ReadonlyArray<StreakLeaderboardSnapshotEntry>,
  viewerPublicProfileId: string,
  metric: StreakLeaderboardMetric,
  resolveName: (publicProfileId: string) => string,
  friendDisplayNamesByPublicProfileId: ReadonlyMap<string, string>,
): StreakLeaderboardReady {
  const ranking = buildViewerPerspectiveRanking(entries, viewerPublicProfileId);

  return {
    status: "ready",
    metric,
    snapshotId: header.snapshotId,
    snapshotGeneratedAt: header.generatedAt,
    asOfUtcDate: header.asOfUtcDate,
    nextRefreshAfter: computeNextRefreshAfter(header.generatedAt),
    participantCount: ranking.ranked.length,
    viewer: {
      publicProfileId: viewerPublicProfileId,
      displayName: STREAK_LEADERBOARD_VIEWER_DISPLAY_NAME,
      rank: ranking.viewerRank,
      streakDays: ranking.viewerStreakDays,
    },
    rows: buildCompactRows(
      ranking.ranked,
      ranking.viewerRank,
      resolveName,
      friendDisplayNamesByPublicProfileId,
    ),
    rankingRows: buildRankingRows(ranking.ranked, resolveName, friendDisplayNamesByPublicProfileId),
  };
}

async function readLatestStreakLeaderboardSnapshotHeaderInExecutor(
  executor: DatabaseExecutor,
): Promise<StreakLeaderboardSnapshotHeader | null> {
  const result = await executor.query<StreakLeaderboardSnapshotHeaderRow>(
    [
      "SELECT",
      "snapshots.snapshot_id::text AS snapshot_id,",
      "snapshots.generated_at AS generated_at,",
      "snapshots.as_of_utc_date AS as_of_utc_date",
      "FROM community.streak_leaderboard_snapshots AS snapshots",
      "WHERE snapshots.metric_version = $1",
      "ORDER BY snapshots.as_of_utc_date DESC",
      "LIMIT 1",
    ].join(" "),
    [STREAK_LEADERBOARD_SNAPSHOT_METRIC_VERSION],
  );

  const row = result.rows[0];
  if (row === undefined) {
    return null;
  }

  return {
    snapshotId: row.snapshot_id,
    generatedAt: normalizeTimestamp(row.generated_at),
    asOfUtcDate: normalizeUtcDate(row.as_of_utc_date),
  };
}

async function readStreakLeaderboardSnapshotEntriesInExecutor(
  executor: DatabaseExecutor,
  snapshotId: string,
): Promise<ReadonlyArray<StreakLeaderboardSnapshotEntry>> {
  const result = await executor.query<StreakLeaderboardSnapshotEntryRow>(
    [
      "SELECT",
      "entries.public_profile_id::text AS public_profile_id,",
      "entries.streak_days AS streak_days,",
      "entries.base_sort_position AS base_sort_position",
      "FROM community.streak_leaderboard_snapshot_entries AS entries",
      "WHERE entries.snapshot_id = $1::uuid",
      "AND community.public_profile_participates(entries.public_profile_id)",
      "ORDER BY entries.base_sort_position ASC",
    ].join(" "),
    [snapshotId],
  );

  return result.rows.map((row) => ({
    publicProfileId: row.public_profile_id,
    streakDays: normalizeNonNegativeInteger(row.streak_days, "streak_days"),
    baseSortPosition: normalizePositiveInteger(row.base_sort_position, "base_sort_position"),
  }));
}

async function readViewerFriendDisplayNamesInExecutor(
  executor: DatabaseExecutor,
): Promise<ReadonlyMap<string, string>> {
  const result = await executor.query<StreakLeaderboardFriendDisplayNameRow>(
    [
      "SELECT",
      "friend_labels.friend_public_profile_id::text AS friend_public_profile_id,",
      "friend_labels.friend_display_name AS friend_display_name",
      "FROM community.read_current_user_leaderboard_friend_labels() AS friend_labels",
      "ORDER BY friend_labels.friend_public_profile_id",
    ].join(" "),
    [],
  );

  const friendDisplayNamesByPublicProfileId = new Map<string, string>();
  for (const row of result.rows) {
    friendDisplayNamesByPublicProfileId.set(
      row.friend_public_profile_id,
      normalizeFriendDisplayName(row.friend_display_name, row.friend_public_profile_id),
    );
  }

  return friendDisplayNamesByPublicProfileId;
}

export async function loadStreakLeaderboardInExecutor(
  executor: DatabaseExecutor,
  request: StreakLeaderboardRequest,
): Promise<StreakLeaderboard> {
  assertStreakLeaderboardReadTransport(request.transport);

  const metric = resolveStreakLeaderboardMetric(request.localeHint);
  await applyUserDatabaseScopeInExecutor(executor, { userId: request.userId });

  const viewerProfile = await ensurePublicProfileForCurrentUserInExecutor(executor);
  if (!viewerProfile.leaderboardParticipationEnabled) {
    return buildNonReadyStreakLeaderboard("participation_disabled", request.localeHint);
  }

  const snapshotHeader = await readLatestStreakLeaderboardSnapshotHeaderInExecutor(executor);
  if (snapshotHeader === null) {
    return buildNonReadyStreakLeaderboard("snapshot_unavailable", request.localeHint);
  }

  const friendDisplayNamesByPublicProfileId = await readViewerFriendDisplayNamesInExecutor(executor);
  const entries = await readStreakLeaderboardSnapshotEntriesInExecutor(executor, snapshotHeader.snapshotId);
  const wordPools = getAnonymousDisplayNameWordPools(request.localeHint);
  const resolveName = (publicProfileId: string): string => createAnonymousDisplayName(publicProfileId, wordPools);

  return buildReadyStreakLeaderboard(
    snapshotHeader,
    entries,
    viewerProfile.publicProfileId,
    metric,
    resolveName,
    friendDisplayNamesByPublicProfileId,
  );
}

export async function loadStreakLeaderboard(
  request: StreakLeaderboardRequest,
): Promise<StreakLeaderboard> {
  if (request.transport === "guest") {
    return buildNonReadyStreakLeaderboard("linked_account_required", request.localeHint);
  }

  return unsafeTransaction(
    async (executor) => loadStreakLeaderboardInExecutor(executor, request),
  );
}
