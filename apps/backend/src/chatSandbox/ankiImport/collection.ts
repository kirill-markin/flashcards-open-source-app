import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import {
  ankiMemoryStateSchema,
  ankiRatingSchema,
  ankiReviewTimestampSchema,
  ankiSourceScheduleSchema,
  maximumAnkiReviewsPerCard,
  type AnkiSourceSchedule,
} from "../../scheduling/ankiImport";
import type { AnkiImportMode, AnkiWriteRequest, RenderedAnkiCard } from "./contract";

const secondsPerDay = 86_400;
const epochSecondsThreshold = 1_000_000_000;
const collectionConfigSchema = z.object({
  schedVer: z.union([z.literal(1), z.literal(2)]).optional(),
  creationOffset: z.number().int().gte(-1_440).lte(1_440).optional(),
  localOffset: z.number().int().gte(-1_440).lte(1_440).optional(),
  rollover: z.number().int().gte(0).lte(23).optional(),
});
const sourceStatusSchema = z.object({
  type: z.number().int().gte(0).lte(3),
  queue: z.number().int().gte(-3).lte(4),
});
const sourceScheduleSchema = sourceStatusSchema.extend({
  due: z.number().int(),
  odue: z.number().int(),
  odid: z.number().int(),
  ivl: z.number().int().nonnegative(),
  reps: z.number().int().nonnegative(),
  lapses: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
});
const reviewRowSchema = z.object({ id: ankiReviewTimestampSchema, ease: ankiRatingSchema });

function withCollection<T>(bytes: Uint8Array, read: (database: DatabaseSync) => T): T {
  const directory = mkdtempSync(join(tmpdir(), "anki-import-"));
  try {
    const path = join(directory, "collection.sqlite");
    writeFileSync(path, bytes, { mode: 0o600 });
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      database.exec("PRAGMA trusted_schema = OFF");
      const tables = new Set(database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()
        .map(({ name }) => name));
      if (!tables.has("cards") || !tables.has("revlog") || !tables.has("col")) {
        throw new Error("The collection is missing Anki's cards, revlog or col table");
      }
      return read(database);
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function inspectAnkiCollection(bytes: Uint8Array): boolean {
  return withCollection(bytes, (database) => database.prepare(`
      SELECT EXISTS(SELECT 1 FROM cards WHERE type <> 0) OR
             EXISTS(SELECT 1 FROM revlog JOIN cards ON cards.id = revlog.cid
               WHERE revlog.ease BETWEEN 1 AND 4 AND (revlog.type < 3 OR (revlog.type = 3 AND revlog.factor <> 0))) AS studied
    `).get()?.studied === 1);
}

function readDayZeroSeconds(database: DatabaseSync): number {
  const collection = z.object({ crt: z.number().int().positive(), conf: z.string() }).parse(
    database.prepare("SELECT crt, conf FROM col").get(),
  );
  const hasConfigTable = database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'config' AND type = 'table'").get() !== undefined;
  const rawConfig = hasConfigTable
    ? Object.fromEntries(database.prepare(`
      SELECT key AS name, CAST(val AS TEXT) AS value FROM config WHERE key IN ('schedVer', 'creationOffset', 'localOffset', 'rollover')
    `).all().map(({ name, value }) => [String(name), JSON.parse(String(value))]))
    : JSON.parse(collection.conf);
  const config = collectionConfigSchema.parse(rawConfig);
  if (config.schedVer !== 2) {
    return collection.crt;
  }

  const creationOffset = config.creationOffset ?? config.localOffset;
  if (creationOffset === undefined) {
    if (config.rollover !== undefined && config.rollover !== 4) {
      throw new Error("Anki stored a custom day boundary without a time zone offset");
    }
    return collection.crt;
  }

  // The due day counts from the collection's creation date in its original offset. APKG export
  // keeps that offset; a full collection may also store the rollover and last known local offset.
  const creationLocalDay = Math.floor((collection.crt - creationOffset * 60) / secondsPerDay);
  const localOffset = config.localOffset ?? creationOffset;
  return creationLocalDay * secondsPerDay + (config.rollover ?? 4) * 3_600 + localOffset * 60;
}

const usableReviewRowsSql = `
  SELECT id, ease FROM revlog
  WHERE cid = ? AND ease BETWEEN 1 AND 4 AND (type < 3 OR (type = 3 AND factor <> 0))
    AND id > COALESCE((SELECT max(id) FROM revlog WHERE cid = ? AND type = 4 AND factor = 0), 0)
`;

function readScheduleEvidence(
  database: DatabaseSync,
  cardId: number,
  row: Readonly<Record<string, SQLOutputValue>>,
): AnkiSourceSchedule["evidence"] {
  const memory = ankiMemoryStateSchema.safeParse(row);
  if (memory.success) {
    const latest = database.prepare(`${usableReviewRowsSql} ORDER BY id DESC LIMIT 1`).get(cardId, cardId);
    const latestReviewMs = latest === undefined ? 0 : reviewRowSchema.parse(latest).id;
    const recordedAt = typeof row.lastReviewSeconds === "number"
      ? ankiReviewTimestampSchema.safeParse(row.lastReviewSeconds * 1_000).data : undefined;
    const reviewedAtMs = Math.max(recordedAt ?? 0, latestReviewMs);
    if (reviewedAtMs === 0) {
      throw new Error("Anki's FSRS state has no last-review timestamp");
    }
    return { ...memory.data, reviewedAtMs };
  }

  const rows = database.prepare(`${usableReviewRowsSql} ORDER BY id LIMIT ?`).all(
    cardId, cardId, maximumAnkiReviewsPerCard + 1,
  );
  if (rows.length === 0) {
    throw new Error("The card has neither Anki FSRS memory nor a usable review log");
  }
  if (rows.length > maximumAnkiReviewsPerCard) {
    throw new Error(`The review log exceeds ${maximumAnkiReviewsPerCard} entries`);
  }
  return { reviews: rows.map((value) => {
    const { id, ease } = reviewRowSchema.parse(value);
    return [id, ease];
  }) };
}

function readSchedule(
  database: DatabaseSync,
  cardId: number,
  source: Readonly<Record<string, SQLOutputValue>>,
  dayZeroSeconds: () => number,
): AnkiSourceSchedule {
  // Filtered decks temporarily replace due. Suspended and buried cards also lose their normal queue.
  const row = sourceScheduleSchema.parse(source);
  const filtered = row.odid !== 0;
  if (row.queue === 0 || (row.queue === 4 && !filtered) || (row.queue === 2 && row.type !== 2 && !filtered)) {
    throw new Error(`Anki card type ${row.type} disagrees with queue ${row.queue}`);
  }
  const due = filtered ? row.odue : row.due;
  const dueStoresSeconds = filtered || row.queue < 0 ? due > epochSecondsThreshold : row.queue === 1;
  if (dueStoresSeconds !== (due > epochSecondsThreshold)) {
    throw new Error(`Anki due value ${due} disagrees with queue ${row.queue}`);
  }
  const dueMs = (dueStoresSeconds ? due : dayZeroSeconds() + due * secondsPerDay) * 1_000;
  const dueAt = new Date(ankiReviewTimestampSchema.parse(dueMs)).toISOString();
  return ankiSourceScheduleSchema.parse({
    dueAt,
    reps: row.reps,
    lapses: row.lapses,
    scheduledDays: row.type === 2 && !dueStoresSeconds ? row.ivl : 0,
    state: row.type === 1 ? "learning" : row.type === 2 && !dueStoresSeconds ? "review" : "relearning",
    remainingSteps: row.remaining % 1_000,
    evidence: readScheduleEvidence(database, cardId, source),
  });
}

export function readAnkiImportBatch(
  bytes: Uint8Array,
  mode: AnkiImportMode,
  cards: ReadonlyArray<RenderedAnkiCard>,
): AnkiWriteRequest["cards"] {
  return withCollection(bytes, (database) => {
    const selectCard = database.prepare(mode === "fresh" ? "SELECT type, queue FROM cards WHERE id = ?" : `
      SELECT type, queue, due, odue, odid, ivl, reps, lapses, "left" AS remaining,
        CASE WHEN json_valid(data) THEN json_extract(data, '$.s') END AS stability,
        CASE WHEN json_valid(data) THEN json_extract(data, '$.d') END AS difficulty,
        CASE WHEN json_valid(data) THEN json_extract(data, '$.lrt') END AS lastReviewSeconds
      FROM cards WHERE id = ?
    `);
    let dayZero: number | undefined;
    return cards.map((card) => {
      const value = selectCard.get(card.sourceCardId);
      if (value === undefined) {
        throw new Error(`Anki card ${card.sourceCardId} does not exist in this collection`);
      }
      const { type, queue } = sourceStatusSchema.parse(value);
      let schedule: AnkiSourceSchedule | null = null;
      if (mode === "keep" && type !== 0) {
        try {
          schedule = readSchedule(database, card.sourceCardId, value, () => dayZero ??= readDayZeroSeconds(database));
        } catch (error) {
          throw new Error(`Cannot keep progress for Anki card ${card.sourceCardId}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
      }
      return { ...card, suspended: queue === -1, schedule };
    });
  });
}
