import type pg from "pg";
import type { ReviewEvent } from "../../cards";
import {
  type CardState,
  type DeckState,
  type GuestUpgradeExecutorParam,
  type GuestUpgradeHandlerContext,
  type ReviewEventState,
} from "../models";
import { createQueryResult } from "../queryResult";
import {
  createCardQueryRow,
  createDeckQueryRow,
  createReviewEventQueryRow,
} from "../rowShapes";

export function handleContentExecutorQuery<Row extends pg.QueryResultRow>(
  context: GuestUpgradeHandlerContext,
  text: string,
  params: ReadonlyArray<GuestUpgradeExecutorParam>,
): pg.QueryResult<Row> | null {
  const { state } = context;

  if (text.startsWith("SELECT") && text.includes("FROM content.cards")) {
    const workspaceId = params[0];
    if (typeof workspaceId !== "string") {
      return createQueryResult<Row>([]);
    }

    const cardId = text.includes("WHERE workspace_id = $1 AND card_id = $2")
      ? (typeof params[1] === "string" ? params[1] : null)
      : null;
    const rows = state.cards
      .filter((card) => (
        card.workspace_id === workspaceId
        && (cardId === null || card.card_id === cardId)
      ))
      .sort((left, right) => left.created_at.localeCompare(right.created_at) || left.card_id.localeCompare(right.card_id))
      .map((card) => createCardQueryRow(card) as unknown as Row);
    return createQueryResult<Row>(rows);
  }

  if (text.startsWith("SELECT") && text.includes("FROM content.decks")) {
    const workspaceId = params[0];
    if (typeof workspaceId !== "string") {
      return createQueryResult<Row>([]);
    }

    const deckId = text.includes("WHERE workspace_id = $1 AND deck_id = $2")
      ? (typeof params[1] === "string" ? params[1] : null)
      : null;
    const rows = state.decks
      .filter((deck) => (
        deck.workspace_id === workspaceId
        && (deckId === null || deck.deck_id === deckId)
      ))
      .sort((left, right) => left.created_at.localeCompare(right.created_at) || left.deck_id.localeCompare(right.deck_id))
      .map((deck) => createDeckQueryRow(deck) as unknown as Row);
    return createQueryResult<Row>(rows);
  }

  if (text.startsWith("SELECT incoming.") && text.includes("sync.find_conflicting_workspace_id")) {
    const workspaceId = String(params[0]);
    const skipped = JSON.parse(String(params[1])) as ReadonlyArray<ReviewEvent>;
    return createQueryResult<Row>(skipped.map((event) => {
      const owner = state.reviewEvents.find((row) => row.review_event_id === event.reviewEventId)?.workspace_id;
      const stored = state.reviewEvents.filter((row) => row.workspace_id === workspaceId && (
        row.review_event_id === event.reviewEventId
        || (row.replica_id === event.replicaId && row.client_event_id === event.clientEventId)
      )).sort((left, right) => right.reviewed_at_server.localeCompare(left.reviewed_at_server))[0];
      return {
        review_event_id: event.reviewEventId,
        conflicting_workspace_id: owner === workspaceId ? null : owner ?? null,
        stored_review_event_id: stored?.review_event_id ?? null,
      } as unknown as Row;
    }));
  }

  if (text.startsWith("SELECT") && text.includes("FROM content.review_events")) {
    const rows = state.reviewEvents
      .filter((event) => event.workspace_id === params[0])
      .map((event) => createReviewEventQueryRow(event) as unknown as Row);
    return createQueryResult<Row>(rows);
  }

  if (
    text === "DELETE FROM content.review_events WHERE workspace_id = $1"
    || text === "DELETE FROM content.decks WHERE workspace_id = $1"
    || text === "DELETE FROM content.cards WHERE workspace_id = $1"
  ) {
    const workspaceId = String(params[0]);
    if (text.includes("content.review_events")) {
      // Mirror the public_review_activity_facts.review_event_id ON DELETE CASCADE so
      // facts for deleted review events do not survive (matches the real schema).
      const deletedReviewEventIds = new Set(
        state.reviewEvents
          .filter((reviewEvent) => reviewEvent.workspace_id === workspaceId)
          .map((reviewEvent) => reviewEvent.review_event_id),
      );
      state.reviewEvents = state.reviewEvents.filter((reviewEvent) => reviewEvent.workspace_id !== workspaceId);
      state.publicReviewActivityFacts = state.publicReviewActivityFacts.filter(
        (fact) => !deletedReviewEventIds.has(fact.review_event_id),
      );
    } else if (text.includes("content.decks")) {
      state.decks = state.decks.filter((deck) => deck.workspace_id !== workspaceId);
    } else {
      state.cards = state.cards.filter((card) => card.workspace_id !== workspaceId);
    }
    return createQueryResult<Row>([]);
  }

  if (
    text.startsWith("INSERT INTO content.cards")
    && text.includes("ON CONFLICT DO NOTHING")
  ) {
    const rows: Array<Row> = [];
    const columns = 26;
    if (params.length % columns !== 0) throw new Error("Incomplete card snapshot insert");
    for (let offset = 0; offset < params.length; offset += columns) {
      const values = params.slice(offset, offset + columns);
      const cardId = String(values[0]);
      const workspaceId = String(values[1]);
      if (state.cards.some((card) => card.card_id === cardId)) continue;

      const insertedCard: CardState = {
        card_id: cardId,
        workspace_id: workspaceId,
        front_text: String(values[2]),
        back_text: String(values[3]),
        card_type: String(values[4]),
        status: values[22] as CardState["status"],
        metadata: JSON.parse(String(values[5])) as CardState["metadata"],
        tags: Array.isArray(values[6]) ? values[6].map(String) : [],
        effort_level: String(values[7]),
        due_at: values[8] === null ? null : String(values[8]),
        created_at: String(values[9]),
        reps: Number(values[10]),
        lapses: Number(values[11]),
        fsrs_card_state: String(values[12]),
        fsrs_step_index: values[13] === null ? null : Number(values[13]),
        fsrs_stability: values[14] === null ? null : Number(values[14]),
        fsrs_difficulty: values[15] === null ? null : Number(values[15]),
        fsrs_last_reviewed_at: values[16] === null ? null : String(values[16]),
        fsrs_scheduled_days: values[17] === null ? null : Number(values[17]),
        client_updated_at: String(values[18]),
        last_modified_by_replica_id: String(values[19]),
        last_operation_id: String(values[20]),
        updated_at: String(values[18]),
        deleted_at: values[21] === null ? null : String(values[21]),
      };
      state.cards.push(insertedCard);
      rows.push(createCardQueryRow(insertedCard) as unknown as Row);
    }
    return createQueryResult<Row>(rows);
  }

  const cardUpdateSql = text.endsWith("SELECT * FROM invalidated_cards")
    ? text.replace(/^WITH invalidated_cards AS \(\s*/, "")
    : text;
  if (
    cardUpdateSql.startsWith("UPDATE content.cards SET front_text = $1, back_text = $2,")
    && cardUpdateSql.includes("WHERE workspace_id = $19 AND card_id = $20 RETURNING")
  ) {
    const workspaceId = String(params[18]);
    const cardId = String(params[19]);
    const index = state.cards.findIndex((card) => card.workspace_id === workspaceId && card.card_id === cardId);
    if (index === -1) {
      return createQueryResult<Row>([]);
    }

    const current = state.cards[index];
    if (current === undefined) {
      return createQueryResult<Row>([]);
    }

    const updatedCard: CardState = {
      ...current,
      front_text: String(params[0]),
      back_text: String(params[1]),
      card_type: String(params[2]),
      status: (params[21] ?? current.status) as CardState["status"],
      metadata: JSON.parse(String(params[3])) as CardState["metadata"],
      tags: Array.isArray(params[4]) ? params[4].map(String) : [],
      effort_level: "fast",
      due_at: params[5] === null ? null : String(params[5]),
      reps: Number(params[6]),
      lapses: Number(params[7]),
      fsrs_card_state: String(params[8]),
      fsrs_step_index: params[9] === null ? null : Number(params[9]),
      fsrs_stability: params[10] === null ? null : Number(params[10]),
      fsrs_difficulty: params[11] === null ? null : Number(params[11]),
      fsrs_last_reviewed_at: params[12] === null ? null : String(params[12]),
      fsrs_scheduled_days: params[13] === null ? null : Number(params[13]),
      deleted_at: params[14] === null ? null : String(params[14]),
      client_updated_at: String(params[15]),
      last_modified_by_replica_id: String(params[16]),
      last_operation_id: String(params[17]),
      updated_at: String(params[15]),
    };
    state.cards[index] = updatedCard;
    return createQueryResult<Row>([createCardQueryRow(updatedCard) as unknown as Row]);
  }

  if (
    text.startsWith("INSERT INTO content.decks")
    && text.includes("ON CONFLICT DO NOTHING")
  ) {
    const deckId = String(params[0]);
    const workspaceId = String(params[1]);
    const existingDeck = state.decks.find((deck) => deck.deck_id === deckId);
    if (existingDeck !== undefined) {
      return createQueryResult<Row>([]);
    }

    const insertedDeck: DeckState = {
      deck_id: deckId,
      workspace_id: workspaceId,
      name: String(params[2]),
      filter_definition: JSON.parse(String(params[3])) as Readonly<Record<string, unknown>>,
      created_at: String(params[4]),
      client_updated_at: String(params[5]),
      last_modified_by_replica_id: String(params[6]),
      last_operation_id: String(params[7]),
      updated_at: String(params[5]),
      deleted_at: params[8] === null ? null : String(params[8]),
    };
    state.decks.push(insertedDeck);
    return createQueryResult<Row>([createDeckQueryRow(insertedDeck) as unknown as Row]);
  }

  if (text.startsWith("UPDATE content.decks")) {
    const workspaceId = String(params[7]);
    const deckId = String(params[8]);
    const index = state.decks.findIndex((deck) => deck.workspace_id === workspaceId && deck.deck_id === deckId);
    if (index === -1) {
      return createQueryResult<Row>([]);
    }

    const current = state.decks[index];
    if (current === undefined) {
      return createQueryResult<Row>([]);
    }

    const updatedDeck: DeckState = {
      ...current,
      name: String(params[0]),
      filter_definition: JSON.parse(String(params[1])) as Readonly<Record<string, unknown>>,
      created_at: String(params[2]),
      deleted_at: params[3] === null ? null : String(params[3]),
      client_updated_at: String(params[4]),
      last_modified_by_replica_id: String(params[5]),
      last_operation_id: String(params[6]),
      updated_at: String(params[4]),
    };
    state.decks[index] = updatedDeck;
    return createQueryResult<Row>([createDeckQueryRow(updatedDeck) as unknown as Row]);
  }

  if (
    text.startsWith("INSERT INTO content.review_events")
    && text.includes("ON CONFLICT DO NOTHING")
  ) {
    const workspaceId = String(params[0]);
    const events = JSON.parse(String(params[1])) as ReadonlyArray<ReviewEvent>;
    const rows: Array<Row> = [];
    for (const event of events) {
      if (state.reviewEvents.some((row) => row.review_event_id === event.reviewEventId || (
        row.workspace_id === workspaceId && row.replica_id === event.replicaId && row.client_event_id === event.clientEventId
      ))) {
        continue;
      }
      const inserted: ReviewEventState = {
        review_event_id: event.reviewEventId,
        workspace_id: workspaceId,
        card_id: event.cardId,
        replica_id: event.replicaId,
        client_event_id: event.clientEventId,
        rating: event.rating,
        reviewed_at_client: event.reviewedAtClient,
        reviewed_at_server: event.reviewedAtServer,
        reviewed_time_zone: null,
        reviewed_local_date: null,
        reviewed_time_zone_source: null,
        reviewed_by_user_id: state.currentUserId,
      };
      state.reviewEvents.push(inserted);
      rows.push(createReviewEventQueryRow(inserted) as unknown as Row);
    }
    return createQueryResult<Row>(rows);
  }

  if (text.startsWith("WITH updated_reviews AS") && text.includes("UPDATE content.review_events")) {
    const dates = JSON.parse(String(params[1])) as ReadonlyArray<{
      review_event_id: string;
      time_zone: string;
      local_date: string;
      time_zone_source: string;
    }>;
    const rows: Array<Row> = [];
    for (const date of dates) {
      const index = state.reviewEvents.findIndex((event) => event.review_event_id === date.review_event_id
        && event.reviewed_by_user_id === params[0]);
      if (index !== -1) {
        state.reviewEvents[index] = {
          ...state.reviewEvents[index],
          reviewed_time_zone: date.time_zone,
          reviewed_local_date: date.local_date,
          reviewed_time_zone_source: date.time_zone_source,
        };
        rows.push({ review_event_id: date.review_event_id } as unknown as Row);
      }
    }
    return createQueryResult<Row>(rows);
  }

  return null;
}
