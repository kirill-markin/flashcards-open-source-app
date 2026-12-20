import { createBrowserUuidV4 } from "../../../browserUuid";
import type { PracticeCandidates, PracticeCursor } from "../../../localDb/reviews/practiceCandidates";
import { studyStackLimit, type StudyStackEntry } from "../../../types/studyActions";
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

export type PracticePresentation = PracticePreviewCard & Readonly<{ presentationId: string; pinnedActionId?: string }>;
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
  remember: (actionId: string) => void;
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
  discarded: WeakSet<Repeat>;
  // Keep the most recent timer removable without searching the heap on a failed write.
  latest: Repeat | null;
}>;

type Candidate = Readonly<{ cardId: string; repeat: Repeat | null }>;
type WarmCard = Readonly<{ card: Card; repeat: Repeat | null }>;
type Window = Readonly<{ ready: ReadonlyArray<WarmCard>; tail: Queue }>;
type State = Window & Readonly<{ current: ShownCard | null; prepared: PracticePresentation | null }>;

function firstPass(discarded: WeakSet<Repeat>): Queue {
  return { discarded, unseen: [], after: null, hasMore: true, repeats: null, latest: null };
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

function trimDiscarded(queue: Queue): Queue {
  // An undone timer may be anywhere in the heap. Remove it lazily without walking the session.
  while (queue.repeats !== null && queue.discarded.has(queue.repeats.value)) {
    queue = { ...queue, repeats: merge(queue.repeats.left, queue.repeats.right) };
  }
  if (queue.latest !== null && queue.discarded.has(queue.latest)) queue = { ...queue, latest: null };
  return queue;
}

function take(source: Queue, now: number): Readonly<{ candidate: Candidate; tail: Queue }> | null {
  const queue = trimDiscarded(source);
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
  return { ready, tail: trimDiscarded(tail), removed };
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

function pinnedCardIds(...items: ReadonlyArray<PracticePresentation | null>): ReadonlyArray<string> {
  return items.flatMap((item) => item?.pinnedActionId === undefined ? [] : [item.card.cardId]);
}

function rechecked<T extends PracticePresentation>(item: T | null, cards: ReadonlyMap<string, Card>): T | null {
  if (item === null) return null;
  const card = cards.get(item.card.cardId);
  return card === undefined ? null : { ...item, card };
}

export type PracticeHistory = Readonly<{
  stack: ReadonlyArray<StudyStackEntry>;
  rolledBackUndoIds: ReadonlySet<string>;
}>;

export type PracticeSession = Readonly<{
  snapshot: () => PracticeSnapshot;
  restore: (card: Card, actionId: string, confirmed: boolean) => PracticeSnapshot;
  reconcileUndos: (history: PracticeHistory) => boolean;
  refill: () => Promise<PracticeSnapshot | null>;
  refresh: (source: PracticeCandidates, removedCardIds?: ReadonlySet<string>) => Promise<PracticeSnapshot | null>;
  advance: (presentationId: string, action: PracticeAction, timing: PracticeTiming, repeatInScope?: boolean) => PracticeTransition | null;
  preview: (limit: number) => Promise<PracticePreview | null>;
  end: () => void;
}>;

export function createPracticeSession(initialSource: PracticeCandidates, clock: () => number): PracticeSession {
  const touched = new Map<string, Repeat>();
  const discarded = new WeakSet<Repeat>();
  const timers = new Map<string, { prior: Repeat | undefined; repeat: Repeat }>();
  const provisionalUndos = new Map<string, { cardId: string; repeat: Repeat | undefined; confirmed: boolean }>();
  let source = initialSource;
  let state: State = { current: null, prepared: null, ready: [], tail: firstPass(discarded) };
  let turn = 0;
  let reversibleTap: Repeat | null = null;
  let generation = 0;
  let invalidated: {
    readonly ids: ReadonlyArray<string>;
    readonly preparedPresentationId: string | undefined;
    read: Promise<PracticeSnapshot | null> | null;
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

  async function refillAfterPinCheck(check: NonNullable<typeof invalidated>): Promise<PracticeSnapshot | null> {
    let updated: ReadonlyMap<string, Card>;
    try {
      updated = await source.loadCards(check.ids, pinnedCardIds(state.current, state.prepared));
    } catch (error) {
      if (check !== invalidated) return null;
      check.read = null;
      throw error;
    }
    if (check !== invalidated) return null;
    reconcilePins(updated);
    return refill();
  }

  async function refill(): Promise<PracticeSnapshot | null> {
    if (ended) return null;
    if (invalidated !== null) {
      // A tap without a prepared successor can join the refresh. Both callers need its final snapshot.
      invalidated.read ??= refillAfterPinCheck(invalidated);
      return invalidated.read;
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
      { ready: [], tail: { ...firstPass(discarded), repeats, latest } },
      clock(),
    );
    return refill();
  }

  function restore(card: Card, actionId: string, confirmed: boolean): PracticeSnapshot {
    const { cardId } = card;
    const queued = touched.get(cardId);
    if (queued !== undefined) discarded.add(queued);
    const saved = timers.get(actionId);
    // A turn from another session has no local snapshot, but its pin can displace a live timer.
    provisionalUndos.delete(actionId);
    provisionalUndos.set(actionId, { cardId, repeat: saved?.repeat ?? queued, confirmed });
    if (provisionalUndos.size > studyStackLimit) provisionalUndos.delete(provisionalUndos.keys().next().value!);
    const prior = saved?.prior === undefined ? undefined : { ...saved.prior };
    if (prior === undefined) touched.delete(cardId);
    else touched.set(cardId, prior);
    const now = clock();
    const shown = {
      ...present({ card, repeat: prior ?? null }), shownEarly: prior !== undefined && prior.returnAtMillis > now,
      pinnedActionId: actionId,
    };
    const pins = [state.current, state.prepared].filter((item) => item !== null && item.card.cardId !== cardId);
    const ready = state.ready.filter((item) => item.card.cardId !== cardId);
    if (pins[1]) ready.unshift({ card: pins[1].card, repeat: touched.get(pins[1].card.cardId) ?? null });
    const tail = { ...state.tail, unseen: state.tail.unseen.filter((id) => id !== cardId) };
    // A displaced Undo pin may have left the filter. Refill must read it without the pin exemption.
    const window = pins[1]?.pinnedActionId !== undefined && invalidated === null
      ? { ready: [], tail: upcoming({ ready, tail }) }
      : { ready, tail };
    state = reserve(shown, pins[0] ?? null, window, now);
    if (invalidated !== null) {
      invalidated = {
        ids: [...new Set([cardId, ...invalidated.ids])],
        preparedPresentationId: state.prepared?.presentationId, read: null,
      };
      state = { ...state, ready: [] };
    }
    reversibleTap = null;
    generation += 1;
    return snapshot();
  }

  function reconcileUndos({ stack, rolledBackUndoIds }: PracticeHistory): boolean {
    const restored = new Map<string, Repeat | undefined>();
    const returned = new Set(stack.map((entry) => entry.actionId));
    function restoreTurn(actionId: string): void {
      const undo = provisionalUndos.get(actionId);
      if (!undo) return;
      const { cardId, repeat } = undo;
      if (!restored.has(cardId) || (repeat?.turn ?? 0) > (restored.get(cardId)?.turn ?? 0)) {
        restored.set(cardId, repeat);
      }
      provisionalUndos.delete(actionId);
    }

    // A confirmed turn can be evicted before refusal. A speculative grade may
    // itself have been rejected, so wait for it to reappear on the stack.
    for (const id of rolledBackUndoIds) {
      if (!returned.has(id) && provisionalUndos.get(id)?.confirmed) restoreTurn(id);
    }
    for (const { actionId, payload: { cardId } } of [...stack].reverse()) {
      const timer = timers.get(actionId);
      // A later surviving turn may have captured the provisional timer or a rejected dependent turn.
      const prior = restored.get(cardId);
      if (timer !== undefined && restored.has(cardId) && timer.repeat.turn > (prior?.turn ?? 0)) {
        timer.prior = prior;
        restored.set(cardId, timer.repeat);
      }
      restoreTurn(actionId);
    }
    const removed = new Set<string>();
    let { tail, current, prepared } = state;
    for (const item of [current, prepared]) {
      if (item?.pinnedActionId === undefined) continue;
      const { card: { cardId }, pinnedActionId } = item;
      if (rolledBackUndoIds.has(pinnedActionId) || returned.has(pinnedActionId)) {
        if (!restored.has(cardId)) restored.set(cardId, touched.get(cardId));
        continue;
      }
      // A newer Undo may have already pinned this card before the delayed pull.
      // Correct its prior timer in place without replacing the presentation.
      const prior = restored.get(cardId);
      restored.delete(cardId);
      const timer = timers.get(pinnedActionId);
      if (!prior || !timer || timer.repeat.turn <= prior.turn || (timer.prior?.turn ?? 0) >= prior.turn) continue;
      timer.prior = prior;
      touched.set(cardId, { ...prior });
      const { returnAtMillis } = prior;
      if (item === current) current = { ...current, returnAtMillis, shownEarly: returnAtMillis > clock() };
      else prepared = { ...item, returnAtMillis };
    }
    for (const [cardId, repeat] of restored) {
      const queued = touched.get(cardId);
      if (repeat !== undefined && queued?.turn === repeat.turn && !pinnedCardIds(current, prepared).includes(cardId)) continue;
      if (queued !== undefined) discarded.add(queued);
      if (repeat === undefined) {
        touched.delete(cardId);
      } else {
        // A discarded heap node cannot be revived. Install a fresh node with the saved deadline and turn.
        const replacement = { ...repeat };
        touched.set(cardId, replacement);
        tail = enqueue(tail, replacement);
      }
      if (reversibleTap?.cardId === cardId) reversibleTap = null;
      removed.add(cardId);
      if (current?.card.cardId === cardId) current = null;
      if (prepared?.card.cardId === cardId) prepared = null;
    }
    if (removed.size === 0 && current === state.current && prepared === state.prepared) return false;
    if (invalidated !== null) {
      const ids = invalidated.ids.filter((id) => !removed.has(id));
      invalidated = ids.length === 0 ? null : { ...invalidated, ids, read: null };
    }
    const ready = state.ready.filter(({ card }) => !removed.has(card.cardId));
    state = reserve(current, prepared, { ready, tail }, clock());
    generation += 1;
    return true;
  }

  function advance(presentationId: string, action: PracticeAction, timing: PracticeTiming, repeatInScope = true): PracticeTransition | null {
    const shown = state.current;
    if (ended || shown === null || shown.presentationId !== presentationId || isPromotionPending()) return null;
    const tappedAtMillis = clock();
    const delaySeconds = practiceDelaySeconds(timing, action);
    const cardId = shown.card.cardId;
    const priorTimer = touched.get(cardId);
    const repeat = { cardId, returnAtMillis: tappedAtMillis + delaySeconds * 1000, turn: turn + 1 };
    let window: Window = state;
    if (invalidated === null) {
      const queue = repeatInScope ? enqueue(upcoming(state), repeat) : upcoming(state);
      const cache = new Map(warmCards(state).map((card) => [card.cardId, card]));
      window = select(queue, cache, warmHeadSize, tappedAtMillis);
    }
    state = reserve(null, state.prepared, window, tappedAtMillis);
    if (repeatInScope) touched.set(cardId, repeat);
    else touched.delete(cardId);
    turn = repeat.turn;
    reversibleTap = repeat;
    generation += 1;

    const rollback = async (): Promise<PracticeSnapshot | null> => {
      if (reversibleTap !== repeat) return null;
      const request = generation;
      const cards = [shown.card, ...warmCards(state)];
      const ids = new Set([...cards.map((card) => card.cardId), ...(invalidated?.ids ?? [])]);
      let updated: Map<string, Card>;
      try {
        updated = new Map(await source.loadCards([...ids], pinnedCardIds(shown, state.current, state.prepared)));
      } catch (error) {
        if (request !== generation) return rollback();
        throw error;
      }
      if (reversibleTap !== repeat) return null;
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
        if (current !== null) prepared = current;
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

    function remember(actionId: string): void {
      if (ended) return;
      timers.set(actionId, { prior: priorTimer, repeat });
      if (timers.size > studyStackLimit) timers.delete(timers.keys().next().value!);
    }
    return { shown, tappedAtMillis, delaySeconds, next: snapshot(), remember, rollback };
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
    timers.clear();
    provisionalUndos.clear();
    touched.clear();
    state = { current: null, prepared: null, ready: [], tail: firstPass(discarded) };
  }

  return { snapshot, refill, refresh, advance, restore, reconcileUndos, preview, end };
}
