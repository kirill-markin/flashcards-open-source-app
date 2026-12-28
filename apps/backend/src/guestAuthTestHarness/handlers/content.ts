import type pg from "pg";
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

  if (text.startsWith("SELECT") && text.includes("FROM content.review_events")) {
    const workspaceId = params[0];
    if (typeof workspaceId !== "string") {
      return createQueryResult<Row>([]);
    }

    const reviewEventId = text.includes("review_event_id = $2")
      ? (typeof params[1] === "string" ? params[1] : null)
      : null;
    const replicaId = text.includes("replica_id = $3")
      ? (typeof params[2] === "string" ? params[2] : null)
      : null;
    const clientEventId = text.includes("client_event_id = $4")
      ? (typeof params[3] === "string" ? params[3] : null)
      : null;
    const rows = state.reviewEvents
      .filter((reviewEvent) => {
        if (reviewEvent.workspace_id !== workspaceId) {
          return false;
        }

        if (reviewEventId === null && replicaId === null && clientEventId === null) {
          return true;
        }

        return reviewEvent.review_event_id === reviewEventId
          || (
            replicaId !== null
            && clientEventId !== null
            && reviewEvent.replica_id === replicaId
            && reviewEvent.client_event_id === clientEventId
          );
      })
      .sort((left, right) => left.reviewed_at_server.localeCompare(right.reviewed_at_server) || left.review_event_id.localeCompare(right.review_event_id))
      .map((reviewEvent) => createReviewEventQueryRow(reviewEvent) as unknown as Row);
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
    const reviewEventId = String(params[0]);
    const workspaceId = String(params[1]);
    const replicaId = String(params[3]);
    const clientEventId = String(params[4]);
    const existingReviewEvent = state.reviewEvents.find((reviewEvent) => (
      reviewEvent.review_event_id === reviewEventId
      || (
        reviewEvent.workspace_id === workspaceId
        && reviewEvent.replica_id === replicaId
        && reviewEvent.client_event_id === clientEventId
      )
    ));
    if (existingReviewEvent !== undefined) {
      return createQueryResult<Row>([]);
    }

    const insertedReviewEvent: ReviewEventState = {
      review_event_id: reviewEventId,
      workspace_id: workspaceId,
      card_id: String(params[2]),
      replica_id: replicaId,
      client_event_id: clientEventId,
      rating: Number(params[5]),
      reviewed_at_client: String(params[6]),
      reviewed_at_server: String(params[7]),
      reviewed_time_zone: null,
      reviewed_local_date: null,
      reviewed_time_zone_source: null,
      // VALUES (..., security.current_user_id()) — immutable authorship from the scope.
      reviewed_by_user_id: typeof state.currentUserId === "string" ? state.currentUserId : null,
    };
    state.reviewEvents.push(insertedReviewEvent);
    return createQueryResult<Row>([createReviewEventQueryRow(insertedReviewEvent) as unknown as Row]);
  }

  if (
    text.startsWith("UPDATE content.review_events")
    && text.includes("SET reviewed_time_zone = $2")
  ) {
    const reviewEventId = String(params[0]);
    const reviewedByUserId = String(params[4]);
    const reviewEventIndex = state.reviewEvents.findIndex((reviewEvent) => (
      reviewEvent.review_event_id === reviewEventId
      && reviewEvent.reviewed_by_user_id === reviewedByUserId
    ));
    if (reviewEventIndex === -1) {
      return createQueryResult<Row>([]);
    }

    const currentReviewEvent = state.reviewEvents[reviewEventIndex];
    if (currentReviewEvent === undefined) {
      return createQueryResult<Row>([]);
    }

    const updatedReviewEvent: ReviewEventState = {
      ...currentReviewEvent,
      reviewed_time_zone: String(params[1]),
      reviewed_local_date: String(params[2]),
      reviewed_time_zone_source: String(params[3]),
    };
    state.reviewEvents[reviewEventIndex] = updatedReviewEvent;
    return createQueryResult<Row>([createReviewEventQueryRow(updatedReviewEvent) as unknown as Row]);
  }

  return null;
}
