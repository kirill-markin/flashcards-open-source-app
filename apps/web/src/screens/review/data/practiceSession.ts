import { createBrowserUuidV4 } from "../../../browserUuid";
import type { PracticeCandidates, PracticeCursor } from "../../../localDb/reviews/practiceCandidates";
import type { Card, ReviewRating } from "../../../types";
import { reviewTimelineLimit } from "./reviewScreenDataState";

const warmHeadSize = 8;

export type PracticeTiming = Readonly<{
  practiceAgainSeconds: number;
  practiceHardSeconds: number;
  practiceGoodSeconds: number;
  practiceEasySeconds: number;
  practiceLaterSeconds: number;
}>;

export const defaultPracticeTiming: PracticeTiming = {
  practiceAgainSeconds: 60,
  practiceHardSeconds: 600,
  practiceGoodSeconds: 900,
  practiceEasySeconds: 1200,
  practiceLaterSeconds: 1500,
};

export type PracticeAction = ReviewRating | "later";

export function practiceDelaySeconds(timing: PracticeTiming, action: PracticeAction): number {
  if (action === "later") return timing.practiceLaterSeconds;
  return [timing.practiceAgainSeconds, timing.practiceHardSeconds, timing.practiceGoodSeconds, timing.practiceEasySeconds][action];
}

export type PracticePreviewCard = Readonly<{ card: Card; returnAtMillis: number | null }>;
export type PracticePreview = Readonly<{
  // Each page replaces the full preview. A sparse page may advance only the cursor.
  cards: ReadonlyArray<PracticePreviewCard>;
  next: (() => Promise<PracticePreview | null>) | null;
}>;

export type PracticePresentation = PracticePreviewCard & Readonly<{ presentationId: string }>;
type ShownCard = PracticePresentation & Readonly<{ shownEarly: boolean }>;

export type PracticeSnapshot = Readonly<{
  current: ShownCard | null;
  prepared: PracticePresentation | null;
  cards: ReadonlyArray<Card>;
  isEmpty: boolean;
  isPromotionPending: boolean;
  // Publish this snapshot before continuing the scan in the background.
  needsRefill: boolean;
}>;

export type PracticeTransition = Readonly<{
  shown: ShownCard;
  tappedAtMillis: number;
  delaySeconds: number;
  next: PracticeSnapshot;
  rollback: () => Promise<PracticeSnapshot | null>;
}>;

type Repeat = Readonly<{ cardId: string; returnAtMillis: number; turn: number }>;
type Heap = Readonly<{ value: Repeat; left: Heap; right: Heap; rank: number }> | null;

function compareRepeats(left: Repeat, right: Repeat): number {
  return left.returnAtMillis - right.returnAtMillis || left.turn - right.turn || left.cardId.localeCompare(right.cardId);
}

// A persistent leftist heap lets a preview walk the same order without cloning or consuming the session.
function merge(left: Heap, right: Heap): Heap {
  if (left === null) return right;
  if (right === null) return left;
  if (compareRepeats(left.value, right.value) > 0) return merge(right, left);
  const a = left.left;
  const b = merge(left.right, right);
  const [long, short] = (a?.rank ?? 0) >= (b?.rank ?? 0) ? [a, b] : [b, a];
  return { value: left.value, left: long, right: short, rank: (short?.rank ?? 0) + 1 };
}

function insert(heap: Heap, value: Repeat): Heap {
  return merge(heap, { value, left: null, right: null, rank: 1 });
}

type Queue = Readonly<{
  unseen: ReadonlyArray<string>;
  after: PracticeCursor | null;
  hasMore: boolean;
  repeats: Heap;
  // Keep the most recent timer removable without searching the heap on a failed write.
  latest: Repeat | null;
}>;

type Candidate = Readonly<{ cardId: string; repeat: Repeat | null }>;
type WarmCard = Readonly<{ card: Card; repeat: Repeat | null }>;
type Window = Readonly<{ ready: ReadonlyArray<WarmCard>; tail: Queue }>;
type State = Window & Readonly<{ current: ShownCard | null; prepared: PracticePresentation | null }>;

function firstPass(): Queue {
  return { unseen: [], after: null, hasMore: true, repeats: null, latest: null };
}

function hasCandidates(queue: Queue): boolean {
  return queue.hasMore || queue.unseen.length > 0 || queue.repeats !== null || queue.latest !== null;
}

function enqueue(queue: Queue, repeat: Repeat): Queue {
  const { latest, repeats } = queue;
  if (latest === null) return { ...queue, latest: repeat };
  if (latest.turn > repeat.turn) return { ...queue, repeats: insert(repeats, repeat) };
  return { ...queue, repeats: insert(repeats, latest), latest: repeat };
}

function take(queue: Queue, now: number): Readonly<{ candidate: Candidate; tail: Queue }> | null {
  const { repeats, latest } = queue;
  const repeat = repeats === null || (latest !== null && compareRepeats(latest, repeats.value) < 0)
    ? latest
    : repeats.value;
  if (repeat !== null && (repeat.returnAtMillis <= now || (queue.unseen.length === 0 && !queue.hasMore))) {
    return {
      candidate: { cardId: repeat.cardId, repeat },
      tail: repeats !== null && repeat === repeats.value
        ? { ...queue, repeats: merge(repeats.left, repeats.right) }
        : { ...queue, latest: null },
    };
  }
  if (queue.unseen.length === 0) return null;
  return {
    candidate: { cardId: queue.unseen[0], repeat: null },
    tail: { ...queue, unseen: queue.unseen.slice(1) },
  };
}

// Only the shown and prepared cards are reserved. Time may reorder the rest of the warm window.
function upcoming(window: Window): Queue {
  let queue = window.tail;
  const unseen: Array<string> = [];
  for (const { card, repeat } of window.ready) {
    if (repeat === null) unseen.push(card.cardId);
    else queue = enqueue(queue, repeat);
  }
  return { ...queue, unseen: [...unseen, ...queue.unseen] };
}

function previewCard(item: WarmCard): PracticePreviewCard {
  return { card: item.card, returnAtMillis: item.repeat?.returnAtMillis ?? null };
}

function present(item: WarmCard): PracticePresentation {
  return { ...previewCard(item), presentationId: createBrowserUuidV4() };
}

function reserve(
  current: ShownCard | null,
  prepared: PracticePresentation | null,
  window: Window,
  now: number,
): State {
  let index = 0;
  let shown = current;
  let next = prepared;
  if (shown === null && (next !== null || window.ready.length > 0)) {
    const promoted = next ?? present(window.ready[index++]);
    shown = { ...promoted, shownEarly: promoted.returnAtMillis !== null && promoted.returnAtMillis > now };
    next = null;
  }
  if (next === null && index < window.ready.length) next = present(window.ready[index++]);
  return { current: shown, prepared: next, ready: window.ready.slice(index), tail: window.tail };
}

function warmCards(state: State): ReadonlyArray<Card> {
  const cards = state.ready.map((item) => item.card);
  if (state.prepared !== null) cards.unshift(state.prepared.card);
  if (state.current !== null) cards.unshift(state.current.card);
  return cards;
}

type Projection = Window & Readonly<{ removed: ReadonlyArray<string> }>;

function select(
  queue: Queue,
  cache: ReadonlyMap<string, Card | null>,
  limit: number,
  now: number,
): Projection {
  let tail = queue;
  const ready: Array<WarmCard> = [];
  const removed: Array<string> = [];
  while (ready.length < limit) {
    const step = take(tail, now);
    if (step === null) break;
    const { cardId, repeat } = step.candidate;
    const card = cache.get(cardId);
    if (card === undefined) break;
    if (card !== null) ready.push({ card, repeat });
    else if (repeat !== null) removed.push(cardId);
    tail = step.tail;
  }
  return { ready, tail, removed };
}

function candidateIds(queue: Queue, limit: number, now: number): ReadonlyArray<string> {
  const ids: Array<string> = [];
  let tail = queue;
  while (ids.length < limit) {
    const step = take(tail, now);
    if (step === null) break;
    ids.push(step.candidate.cardId);
    tail = step.tail;
  }
  return ids;
}

async function project(
  source: PracticeCandidates,
  window: Window,
  pinned: ReadonlyArray<PracticePresentation>,
  touched: ReadonlyMap<string, Repeat>,
  limit: number,
  clock: () => number,
  isCurrent: () => boolean,
): Promise<Readonly<{ queue: Queue; cache: ReadonlyMap<string, Card | null> }> | null> {
  let queue = upcoming(window);
  const cache = new Map<string, Card | null>(window.ready.map(({ card }) => [card.cardId, card]));
  const available = candidateIds(queue, limit, clock());
  if (available.length < limit && queue.hasMore) {
    const excluded = new Set([...pinned.map((item) => item.card.cardId), ...queue.unseen]);
    const exclude = (cardId: string): boolean => touched.has(cardId) || excluded.has(cardId);
    const page = await source.loadPage(queue.after, limit - available.length, exclude);
    if (!isCurrent()) return null;
    const unseen = [...queue.unseen];
    for (const card of page.cards) {
      if (exclude(card.cardId)) continue;
      excluded.add(card.cardId);
      unseen.push(card.cardId);
      cache.set(card.cardId, card);
    }
    queue = { ...queue, unseen, after: page.nextCursor, hasMore: page.nextCursor !== null };
  }

  // A repeat may have elapsed during a live refill's page read.
  const missing = candidateIds(queue, limit, clock()).filter((id) => !cache.has(id));
  if (missing.length > 0) {
    const loaded = await source.loadCards(missing);
    if (!isCurrent()) return null;
    for (const id of missing) cache.set(id, loaded.get(id) ?? null);
  }
  return { queue, cache };
}

function rechecked<T extends PracticePresentation>(item: T | null, cards: ReadonlyMap<string, Card>): T | null {
  if (item === null) return null;
  const card = cards.get(item.card.cardId);
  return card === undefined ? null : { ...item, card };
}

export type PracticeSession = Readonly<{
  snapshot: () => PracticeSnapshot;
  refill: () => Promise<PracticeSnapshot | null>;
  refresh: (source: PracticeCandidates, removedCardIds?: ReadonlySet<string>) => Promise<PracticeSnapshot | null>;
  advance: (presentationId: string, action: PracticeAction, timing: PracticeTiming) => PracticeTransition | null;
  preview: (limit: number) => Promise<PracticePreview | null>;
  end: () => void;
}>;

export function createPracticeSession(initialSource: PracticeCandidates, clock: () => number): PracticeSession {
  const touched = new Map<string, Repeat>();
  let source = initialSource;
  let state: State = { current: null, prepared: null, ready: [], tail: firstPass() };
  let turn = 0;
  let reversibleTap: { repeat: Repeat; needsRecheck: boolean } | null = null;
  let generation = 0;
  let invalidated: {
    readonly ids: ReadonlyArray<string>;
    readonly preparedPresentationId: string | undefined;
    read: Promise<ReadonlyMap<string, Card>> | null;
  } | null = null;
  let ended = false;

  function isPromotionPending(): boolean {
    return state.current !== null && state.current.presentationId === invalidated?.preparedPresentationId;
  }

  function snapshot(): PracticeSnapshot {
    const cards = warmCards(state);
    const more = hasCandidates(state.tail);
    return {
      current: state.current,
      prepared: state.prepared,
      cards,
      isEmpty: cards.length === 0 && !more,
      isPromotionPending: isPromotionPending(),
      needsRefill: !ended && cards.length < warmHeadSize && more,
    };
  }

  function reconcilePins(updated: ReadonlyMap<string, Card>): void {
    if (invalidated === null) return;
    const { current, prepared } = state;
    let { tail } = state;
    // The original question can be tapped during the read. Queue its timer only if still eligible.
    for (const id of invalidated.ids) {
      if (!updated.has(id)) {
        touched.delete(id);
      } else if (current?.card.cardId !== id && prepared?.card.cardId !== id) {
        const repeat = touched.get(id);
        if (repeat !== undefined) tail = enqueue(tail, repeat);
      }
    }
    state = reserve(rechecked(current, updated), rechecked(prepared, updated), { ready: [], tail }, clock());
    invalidated = null;
    generation += 1;
  }

  async function refill(): Promise<PracticeSnapshot | null> {
    if (ended) return null;
    if (invalidated !== null) {
      const check = invalidated;
      let updated: ReadonlyMap<string, Card>;
      try {
        check.read ??= source.loadCards(check.ids);
        updated = await check.read;
      } catch (error) {
        if (check !== invalidated) return null;
        check.read = null;
        throw error;
      }
      if (check !== invalidated) return null;
      reconcilePins(updated);
    }

    const previous = state;
    const isCurrent = (): boolean => state === previous;
    const { current, prepared } = state;
    const pinned = [current, prepared].filter((item) => item !== null);
    const limit = warmHeadSize - pinned.length;
    const result = await project(source, state, pinned, touched, limit, clock, isCurrent);
    if (result === null || !isCurrent()) return null;
    const now = clock();
    const window = select(result.queue, result.cache, limit, now);
    for (const id of window.removed) touched.delete(id);
    state = reserve(current, prepared, window, now);
    if (current !== state.current || prepared !== state.prepared) generation += 1;
    return snapshot();
  }

  function refresh(nextSource: PracticeCandidates, removedCardIds?: ReadonlySet<string>): Promise<PracticeSnapshot | null> {
    if (ended) return Promise.resolve(null);
    source = nextSource;
    generation += 1;
    if (reversibleTap !== null) reversibleTap.needsRecheck = true;
    const { current, prepared } = state;
    const pins = invalidated?.ids ?? [current, prepared]
      .filter((item) => item !== null)
      .map((item) => item.card.cardId);
    const ids: Array<string> = [];
    for (const id of pins) {
      if (removedCardIds?.has(id)) touched.delete(id);
      else ids.push(id);
    }
    invalidated = ids.length === 0 ? null : {
      ids,
      preparedPresentationId: invalidated?.preparedPresentationId ?? prepared?.presentationId,
      read: null,
    };
    const { repeats, latest } = upcoming(state);
    state = reserve(
      current !== null && ids.includes(current.card.cardId) ? current : null,
      prepared !== null && ids.includes(prepared.card.cardId) ? prepared : null,
      { ready: [], tail: { ...firstPass(), repeats, latest } },
      clock(),
    );
    return refill();
  }

  function advance(presentationId: string, action: PracticeAction, timing: PracticeTiming): PracticeTransition | null {
    const shown = state.current;
    if (ended || shown === null || shown.presentationId !== presentationId || isPromotionPending()) return null;
    const tappedAtMillis = clock();
    const delaySeconds = practiceDelaySeconds(timing, action);
    const cardId = shown.card.cardId;
    const priorTimer = touched.get(cardId);
    const repeat = { cardId, returnAtMillis: tappedAtMillis + delaySeconds * 1000, turn: turn + 1 };
    let window: Window = state;
    if (invalidated === null) {
      const queue = enqueue(upcoming(state), repeat);
      const cache = new Map(warmCards(state).map((card) => [card.cardId, card]));
      window = select(queue, cache, warmHeadSize, tappedAtMillis);
    }
    state = reserve(null, state.prepared, window, tappedAtMillis);
    touched.set(cardId, repeat);
    turn = repeat.turn;
    reversibleTap = { repeat, needsRecheck: invalidated !== null };
    generation += 1;

    const rollback = async (): Promise<PracticeSnapshot | null> => {
      if (reversibleTap?.repeat !== repeat) return null;
      const request = generation;
      const cards = [shown.card, ...warmCards(state)];
      const ids = new Set([...cards.map((card) => card.cardId), ...(invalidated?.ids ?? [])]);
      let updated: Map<string, Card>;
      try {
        updated = reversibleTap.needsRecheck || touched.get(cardId) !== repeat
          ? new Map(await source.loadCards([...ids]))
          : new Map(cards.map((card) => [card.cardId, card]));
      } catch (error) {
        if (request !== generation) return rollback();
        throw error;
      }
      if (reversibleTap?.repeat !== repeat) return null;
      if (request !== generation) return rollback();
      reconcilePins(updated);

      // Keep any pages warmed during the lookup, including their cursor progress.
      for (const { card } of state.ready) {
        if (!ids.has(card.cardId)) updated.set(card.cardId, card);
      }
      for (const id of ids) {
        if (!updated.has(id)) touched.delete(id);
      }
      const restored = rechecked(shown, updated);
      updated.delete(cardId);
      let current = rechecked(state.current, updated);
      let prepared = rechecked(state.prepared, updated);
      let tail = upcoming({
        ready: state.ready.filter(({ card }) => updated.has(card.cardId)),
        tail: {
          ...state.tail,
          latest: state.tail.latest === repeat ? null : state.tail.latest,
          unseen: state.tail.unseen.filter((id) => id !== cardId),
        },
      });
      if (restored !== null) {
        if (current !== null && prepared !== null) {
          const displaced = prepared.card.cardId;
          const timer = touched.get(displaced);
          tail = timer === undefined ? { ...tail, unseen: [displaced, ...tail.unseen] } : enqueue(tail, timer);
        }
        if (current !== null) {
          const { card, presentationId, returnAtMillis } = current;
          prepared = { card, presentationId, returnAtMillis };
        }
        current = restored;
      }
      if (restored !== null && priorTimer !== undefined) touched.set(cardId, priorTimer);
      else touched.delete(cardId);

      const now = clock();
      const limit = warmHeadSize - [current, prepared].filter((item) => item !== null).length;
      state = reserve(current, prepared, select(tail, updated, limit, now), now);
      reversibleTap = null;
      generation += 1;
      return snapshot();
    };

    return { shown, tappedAtMillis, delaySeconds, next: snapshot(), rollback };
  }

  async function preview(limit: number): Promise<PracticePreview | null> {
    if (ended || invalidated !== null) return null;
    const request = generation;
    const isCurrent = (): boolean => generation === request;
    const size = Math.min(reviewTimelineLimit, Math.max(0, limit));
    const pinned = [state.current, state.prepared].filter((item) => item !== null).slice(0, size);
    const remaining = size - pinned.length;
    // A repeat expiring mid-read must not displace cards already shown on an earlier page.
    const asOf = clock();

    async function read(window: Window): Promise<PracticePreview | null> {
      if (!isCurrent()) return null;
      const result = await project(source, window, pinned, touched, remaining, () => asOf, isCurrent);
      if (result === null || !isCurrent()) return null;
      const projected = select(result.queue, result.cache, remaining, asOf);
      return {
        cards: [...pinned, ...projected.ready.map(previewCard)],
        next: projected.ready.length < remaining && hasCandidates(projected.tail) ? () => read(projected) : null,
      };
    }

    return read(state);
  }

  function end(): void {
    ended = true;
    generation += 1;
    invalidated = null;
    reversibleTap = null;
    touched.clear();
    state = { current: null, prepared: null, ready: [], tail: firstPass() };
  }

  return { snapshot, refill, refresh, advance, preview, end };
}
