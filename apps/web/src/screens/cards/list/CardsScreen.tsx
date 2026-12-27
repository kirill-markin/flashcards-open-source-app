import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactElement } from "react";
import { Link, useNavigate } from "react-router";
import { isAnalyticsEnabledForCurrentRuntime, isProductAnalyticsCollectionEnabled, track } from "../../../analytics";
import { subscribeToProductAnalyticsCollection } from "../../../analytics/productAnalyticsCollection";
import { useAppData } from "../../../appData";
import { normalizeTagKey } from "../../../appData/domain";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  type IndexedDbOpenRecoveryState,
  useAppErrorDialog,
} from "../../../appError/AppErrorContext";
import { getCardFilterActiveDimensionCount, normalizeCardFilter } from "../../../cardFilters";
import { AnchoredFloatingOverlay, useAnchoredFloatingOutsidePointerDismiss } from "../../../floating";
import { useI18n } from "../../../i18n";
import { CardPreviewText } from "../../../components/CardPreviewText";
import { CardTagsInput, type CardTagsInputHandle } from "../CardTagsInput";
import { queryLocalCardsPage } from "../../../localDb/cards/cards/queryPage";
import { loadWorkspaceTagsSummary } from "../../../localDb/cards/workspace";
import { captureAppOperationError } from "../../../observability/appOperationObservation";
import { cardsRoute } from "../../../routes";
import { useWorkspacePath } from "../../../useWorkspacePath";
import type { Card, CardFilter, CardQuerySort, CardQuerySortDirection, CardQuerySortKey, QueryCardsPage, TagSuggestion } from "../../../types";
import {
  buildCardsLoadingRowPreview,
  readCardsLoadingSnapshot,
  writeCardsLoadingSnapshot,
} from "../../shared/loadingSnapshots";
import { formatCardFilterSummary, formatNullableDateTime, formatTagSummary } from "../../shared/featureFormatting";

type CardsQueryState = Readonly<{
  queryIdentity: string | null;
  items: ReadonlyArray<Card>;
  totalCount: number;
  nextCursor: string | null;
  hasLoaded: boolean;
  isLoading: boolean;
  isLoadingMore: boolean;
  errorMessage: string;
}>;

type CardsQueryRequestKind = "reset" | "refresh" | "loadMore";

type CardsQueryWindow = Readonly<{
  items: ReadonlyArray<Card>;
  totalCount: number;
  nextCursor: string | null;
}>;

type CardsQueryControl = Readonly<{
  queryIdentity: string;
  requestSequence: number;
  acceptedRowCount: number;
  nextCursor: string | null;
  activeRequest: CardsQueryRequestKind | null;
  authoritativeWindow: CardsQueryWindow;
}>;

const cardsPageSize = 50;
const cardsSearchDebounceMs = 300;
const maximumUserSortCount = 3;

async function runRecoveryGuardedLocalRead<ResultType>(
  createRead: () => Promise<ResultType>,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<ResultType> {
  try {
    indexedDbOpenRecoveryState.throwIfFailed();
    const result = await createRead();
    indexedDbOpenRecoveryState.throwIfFailed();
    return result;
  } catch (error) {
    indexedDbOpenRecoveryState.throwIfFailed();
    indexedDbOpenRecoveryState.markFailed(error);
    indexedDbOpenRecoveryState.throwIfFailed();
    throw error;
  }
}

function createInitialCardsQueryState(): CardsQueryState {
  return {
    queryIdentity: null,
    items: [],
    totalCount: 0,
    nextCursor: null,
    hasLoaded: false,
    isLoading: false,
    isLoadingMore: false,
    errorMessage: "",
  };
}

function createEmptyCardsQueryWindow(): CardsQueryWindow {
  return {
    items: [],
    totalCount: 0,
    nextCursor: null,
  };
}

function createCardsQueryWindow(nextPage: QueryCardsPage): CardsQueryWindow {
  return {
    items: nextPage.cards,
    totalCount: nextPage.totalCount,
    nextCursor: nextPage.nextCursor,
  };
}

function createPublishedCardsQueryState(queryIdentity: string, queryWindow: CardsQueryWindow): CardsQueryState {
  return {
    queryIdentity,
    items: queryWindow.items,
    totalCount: queryWindow.totalCount,
    nextCursor: queryWindow.nextCursor,
    hasLoaded: true,
    isLoading: false,
    isLoadingMore: false,
    errorMessage: "",
  };
}

function normalizeCardsSearchText(searchText: string): string | null {
  const normalizedSearchText = searchText.trim();
  return normalizedSearchText === "" ? null : normalizedSearchText;
}

function canTrackCardsSearch(): boolean {
  return isAnalyticsEnabledForCurrentRuntime() && isProductAnalyticsCollectionEnabled();
}

function buildCardsQueryIdentity(
  workspaceId: string | null,
  searchText: string | null,
  filter: CardFilter | null,
  sorts: ReadonlyArray<CardQuerySort>,
): string {
  const normalizedTagKeys = filter === null
    ? null
    : [...new Set(filter.tags.map((tag) => normalizeTagKey(tag)))]
      .sort((leftTag, rightTag) => leftTag.localeCompare(rightTag));

  return JSON.stringify([
    workspaceId,
    searchText?.toLowerCase() ?? null,
    normalizedTagKeys,
    sorts.map((sort) => [sort.key, sort.direction]),
  ]);
}

function ownsCardsQueryRequest(
  control: CardsQueryControl,
  queryIdentity: string,
  requestSequence: number,
): boolean {
  return control.queryIdentity === queryIdentity
    && control.requestSequence === requestSequence;
}

function createEmptyCardFilter(): CardFilter {
  return {
    tags: [],
  };
}

export function getDefaultCardSortDirection(sortKey: CardQuerySortKey): CardQuerySortDirection {
  if (sortKey === "updatedAt") {
    return "desc";
  }

  if (sortKey === "dueAt") {
    return "asc";
  }

  return "asc";
}

export function buildNextCardsTableSorts(
  currentSorts: ReadonlyArray<CardQuerySort>,
  sortKey: CardQuerySortKey,
): ReadonlyArray<CardQuerySort> {
  const existingSort = currentSorts.find((sort) => sort.key === sortKey);
  if (existingSort !== undefined) {
    const remainingSorts = currentSorts.filter((sort) => sort.key !== sortKey);
    const nextDirection: CardQuerySortDirection = existingSort.direction === "asc" ? "desc" : "asc";
    return [{
      key: sortKey,
      direction: nextDirection,
    }, ...remainingSorts].slice(0, maximumUserSortCount);
  }

  return [{
    key: sortKey,
    direction: getDefaultCardSortDirection(sortKey),
  }, ...currentSorts].slice(0, maximumUserSortCount);
}

function getSortPriority(
  sorts: ReadonlyArray<CardQuerySort>,
  sortKey: CardQuerySortKey,
): number | null {
  const index = sorts.findIndex((sort) => sort.key === sortKey);
  return index === -1 ? null : index + 1;
}

function mergeCardsQueryWindow(
  currentWindow: CardsQueryWindow,
  nextPage: QueryCardsPage,
): CardsQueryWindow {
  return {
    items: [...currentWindow.items, ...nextPage.cards],
    totalCount: nextPage.totalCount,
    nextCursor: nextPage.nextCursor,
  };
}

export function CardsScreen(): ReactElement {
  const {
    activeWorkspace,
    cloudSettings,
    localReadVersion,
    session,
  } = useAppData();
  const { indexedDbOpenRecoveryState, showCapturedTechnicalError } = useAppErrorDialog();
  const { t, formatDateTime, formatNumber } = useI18n();
  const navigate = useNavigate();
  const workspacePath = useWorkspacePath();
  const [searchText, setSearchText] = useState<string>("");
  const [debouncedSearchText, setDebouncedSearchText] = useState<string>("");
  const [sorts, setSorts] = useState<ReadonlyArray<CardQuerySort>>([]);
  const [cardFilter, setCardFilter] = useState<CardFilter | null>(null);
  const [draftCardFilter, setDraftCardFilter] = useState<CardFilter | null>(null);
  const [isFilterPopoverOpen, setIsFilterPopoverOpen] = useState<boolean>(false);
  const [cardsQueryState, setCardsQueryState] = useState<CardsQueryState>(createInitialCardsQueryState);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const loadMoreSentinelRef = useRef<HTMLTableRowElement | null>(null);
  const loadMoreSentinelIntersectionConsumedRef = useRef<boolean>(false);
  const filterWrapRef = useRef<HTMLDivElement | null>(null);
  const filterPopoverRef = useRef<HTMLDivElement | null>(null);
  const filterTagsInputRef = useRef<CardTagsInputHandle | null>(null);
  const observationIdentityRef = useRef<Readonly<{
    userId: string | null;
    installationId: string | null;
  }>>({
    userId: null,
    installationId: null,
  });
  const cardsQueryControlRef = useRef<CardsQueryControl>({
    queryIdentity: "",
    requestSequence: 0,
    acceptedRowCount: 0,
    nextCursor: null,
    activeRequest: null,
    authoritativeWindow: createEmptyCardsQueryWindow(),
  });
  const isSearchComposingRef = useRef<boolean>(false);
  const searchCompositionStartRef = useRef<string | null>(null);
  const pendingSearchWorkspaceRef = useRef<string | null>(null);
  const searchAnalyticsTimerRef = useRef<number | null>(null);
  const [isSearchSettled, setIsSearchSettled] = useState<boolean>(false);
  const observedQueryIdentityRef = useRef<string | null>(null);
  const observedLocalReadVersionRef = useRef<number>(localReadVersion);
  const [tagSuggestions, setTagSuggestions] = useState<ReadonlyArray<TagSuggestion>>([]);

  const normalizedSearchText = normalizeCardsSearchText(debouncedSearchText);
  const cardsQueryIdentity = buildCardsQueryIdentity(
    activeWorkspace?.workspaceId ?? null,
    normalizedSearchText,
    cardFilter,
    sorts,
  );
  const activeFilterDimensionCount = getCardFilterActiveDimensionCount(cardFilter);
  const hasActiveSearchOrFilter = normalizedSearchText !== null || cardFilter !== null;
  const draftFilterValue = draftCardFilter ?? createEmptyCardFilter();
  const cardsLoadingSnapshot = activeWorkspace === null ? null : readCardsLoadingSnapshot(activeWorkspace.workspaceId);
  const isInitialCardsLoad = cardsQueryState.isLoading && cardsQueryState.hasLoaded === false;
  observationIdentityRef.current = {
    userId: session?.userId ?? null,
    installationId: cloudSettings?.installationId ?? null,
  };

  const closeFilterPopoverWithoutApply = useCallback((): void => {
    setIsFilterPopoverOpen(false);
    setDraftCardFilter(cardFilter);
  }, [cardFilter]);

  useAnchoredFloatingOutsidePointerDismiss({
    triggerRef: filterWrapRef,
    overlayRef: filterPopoverRef,
    enabled: isFilterPopoverOpen,
    onClose: closeFilterPopoverWithoutApply,
  });

  useEffect(() => {
    if (indexedDbOpenRecoveryState.isFailed) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      setDebouncedSearchText(searchText);
    }, cardsSearchDebounceMs);

    return () => window.clearTimeout(timeoutId);
  }, [indexedDbOpenRecoveryState.isFailed, searchText]);

  const cancelPendingSearch = useCallback((): void => {
    searchCompositionStartRef.current = null;
    pendingSearchWorkspaceRef.current = null;
    if (searchAnalyticsTimerRef.current !== null) {
      window.clearTimeout(searchAnalyticsTimerRef.current);
      searchAnalyticsTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeToProductAnalyticsCollection(() => {
      if (!canTrackCardsSearch()) cancelPendingSearch();
    });
    return () => {
      unsubscribe();
      cancelPendingSearch();
    };
  }, [activeWorkspace?.workspaceId, cancelPendingSearch]);

  function scheduleSearchAnalytics(value: string, previousValue: string): void {
    cancelPendingSearch();
    const nextSearch = normalizeCardsSearchText(value);
    if (
      nextSearch === null
      || nextSearch.toLowerCase() === normalizeCardsSearchText(previousValue)?.toLowerCase()
      || activeWorkspace === null
      || !canTrackCardsSearch()
    ) {
      return;
    }

    // The list can already show a provisional IME value when composition commits.
    pendingSearchWorkspaceRef.current = activeWorkspace.workspaceId;
    setIsSearchSettled(false);
    searchAnalyticsTimerRef.current = window.setTimeout(() => {
      searchAnalyticsTimerRef.current = null;
      setIsSearchSettled(true);
    }, cardsSearchDebounceMs);
  }

  function acceptCardsQueryWindow(
    queryIdentity: string,
    requestSequence: number,
    queryWindow: CardsQueryWindow,
  ): void {
    cardsQueryControlRef.current = {
      queryIdentity,
      requestSequence,
      acceptedRowCount: queryWindow.items.length,
      nextCursor: queryWindow.nextCursor,
      activeRequest: null,
      authoritativeWindow: queryWindow,
    };

    loadMoreSentinelIntersectionConsumedRef.current = false;
    setCardsQueryState(createPublishedCardsQueryState(queryIdentity, queryWindow));
  }

  async function resetCardsQuery(queryIdentity: string): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    const requestSequence = cardsQueryControlRef.current.requestSequence + 1;
    loadMoreSentinelIntersectionConsumedRef.current = false;
    cardsQueryControlRef.current = {
      queryIdentity,
      requestSequence,
      acceptedRowCount: 0,
      nextCursor: null,
      activeRequest: activeWorkspace === null ? null : "reset",
      authoritativeWindow: createEmptyCardsQueryWindow(),
    };

    if (activeWorkspace === null) {
      setCardsQueryState(createInitialCardsQueryState());
      setTagSuggestions([]);
      return;
    }

    setCardsQueryState({
      ...createInitialCardsQueryState(),
      isLoading: true,
    });

    try {
      const [nextPage, tagsSummary] = await Promise.all([
        runRecoveryGuardedLocalRead(() => queryLocalCardsPage(activeWorkspace.workspaceId, {
          searchText: normalizedSearchText,
          cursor: null,
          limit: cardsPageSize,
          sorts,
          filter: cardFilter,
        }), indexedDbOpenRecoveryState),
        runRecoveryGuardedLocalRead(
          () => loadWorkspaceTagsSummary(activeWorkspace.workspaceId),
          indexedDbOpenRecoveryState,
        ),
      ]);
      indexedDbOpenRecoveryState.throwIfFailed();

      if (!ownsCardsQueryRequest(cardsQueryControlRef.current, queryIdentity, requestSequence)) {
        return;
      }

      acceptCardsQueryWindow(
        queryIdentity,
        requestSequence,
        createCardsQueryWindow(nextPage),
      );

      setTagSuggestions(tagsSummary.tags.map((tagSummary) => ({
        tag: tagSummary.tag,
        countState: "ready",
        cardsCount: tagSummary.cardsCount,
      })));
      writeCardsLoadingSnapshot({
        version: 1,
        workspaceId: activeWorkspace.workspaceId,
        totalCount: nextPage.totalCount,
        rows: nextPage.cards.slice(0, 8).map((card) => buildCardsLoadingRowPreview(card)),
        savedAt: new Date().toISOString(),
      });
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      if (!ownsCardsQueryRequest(cardsQueryControlRef.current, queryIdentity, requestSequence)) {
        return;
      }

      cardsQueryControlRef.current = {
        ...cardsQueryControlRef.current,
        activeRequest: null,
      };

      const observationIdentity = observationIdentityRef.current;
      captureAppOperationError(error, {
        feature: "cards",
        operation: "cards_list_load",
        userId: observationIdentity.userId,
        workspaceId: activeWorkspace.workspaceId,
        installationId: observationIdentity.installationId,
        entityId: null,
      });
      showCapturedTechnicalError(error);
      setCardsQueryState((currentState) => ({
        ...currentState,
        hasLoaded: currentState.hasLoaded,
        isLoading: false,
        isLoadingMore: false,
        errorMessage: t("appError.technicalError.message"),
      }));
    }
  }

  async function refreshCardsQuery(queryIdentity: string): Promise<void> {
    if (
      indexedDbOpenRecoveryState.hasFailed()
      || activeWorkspace === null
      || cardsQueryControlRef.current.queryIdentity !== queryIdentity
    ) {
      return;
    }

    const currentControl = cardsQueryControlRef.current;
    const requestSequence = currentControl.requestSequence + 1;
    const refreshLimit = Math.max(cardsPageSize, currentControl.acceptedRowCount);
    cardsQueryControlRef.current = {
      ...currentControl,
      requestSequence,
      activeRequest: "refresh",
    };
    setCardsQueryState((currentState) => ({
      ...currentState,
      isLoading: true,
      isLoadingMore: false,
      errorMessage: "",
    }));

    try {
      const [nextPage, tagsSummary] = await Promise.all([
        runRecoveryGuardedLocalRead(() => queryLocalCardsPage(activeWorkspace.workspaceId, {
          searchText: normalizedSearchText,
          cursor: null,
          limit: refreshLimit,
          sorts,
          filter: cardFilter,
        }), indexedDbOpenRecoveryState),
        runRecoveryGuardedLocalRead(
          () => loadWorkspaceTagsSummary(activeWorkspace.workspaceId),
          indexedDbOpenRecoveryState,
        ),
      ]);
      indexedDbOpenRecoveryState.throwIfFailed();

      if (!ownsCardsQueryRequest(cardsQueryControlRef.current, queryIdentity, requestSequence)) {
        return;
      }

      acceptCardsQueryWindow(
        queryIdentity,
        requestSequence,
        createCardsQueryWindow(nextPage),
      );
      setTagSuggestions(tagsSummary.tags.map((tagSummary) => ({
        tag: tagSummary.tag,
        countState: "ready",
        cardsCount: tagSummary.cardsCount,
      })));
      writeCardsLoadingSnapshot({
        version: 1,
        workspaceId: activeWorkspace.workspaceId,
        totalCount: nextPage.totalCount,
        rows: nextPage.cards.slice(0, 8).map((card) => buildCardsLoadingRowPreview(card)),
        savedAt: new Date().toISOString(),
      });
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      if (!ownsCardsQueryRequest(cardsQueryControlRef.current, queryIdentity, requestSequence)) {
        return;
      }

      cardsQueryControlRef.current = {
        ...cardsQueryControlRef.current,
        activeRequest: null,
      };
      const observationIdentity = observationIdentityRef.current;
      captureAppOperationError(error, {
        feature: "cards",
        operation: "cards_list_load",
        userId: observationIdentity.userId,
        workspaceId: activeWorkspace.workspaceId,
        installationId: observationIdentity.installationId,
        entityId: null,
      });
      showCapturedTechnicalError(error);
      setCardsQueryState((currentState) => ({
        ...currentState,
        isLoading: false,
        isLoadingMore: false,
        errorMessage: t("appError.technicalError.message"),
      }));
    }
  }

  async function loadNextPage(): Promise<void> {
    const currentControl = cardsQueryControlRef.current;
    if (
      indexedDbOpenRecoveryState.hasFailed()
      || activeWorkspace === null
      || currentControl.queryIdentity !== cardsQueryIdentity
      || currentControl.nextCursor === null
      || currentControl.activeRequest !== null
    ) {
      return;
    }

    const requestSequence = currentControl.requestSequence + 1;
    const currentCursor = currentControl.nextCursor;
    cardsQueryControlRef.current = {
      ...currentControl,
      requestSequence,
      activeRequest: "loadMore",
    };
    setCardsQueryState((currentState) => ({
      ...currentState,
      isLoadingMore: true,
      errorMessage: "",
    }));

    try {
      const nextPage = await queryLocalCardsPage(activeWorkspace.workspaceId, {
        searchText: normalizedSearchText,
        cursor: currentCursor,
        limit: cardsPageSize,
        sorts,
        filter: cardFilter,
      });
      indexedDbOpenRecoveryState.throwIfFailed();

      if (!ownsCardsQueryRequest(cardsQueryControlRef.current, cardsQueryIdentity, requestSequence)) {
        return;
      }

      acceptCardsQueryWindow(
        cardsQueryIdentity,
        requestSequence,
        mergeCardsQueryWindow(currentControl.authoritativeWindow, nextPage),
      );
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      if (!ownsCardsQueryRequest(cardsQueryControlRef.current, cardsQueryIdentity, requestSequence)) {
        return;
      }

      cardsQueryControlRef.current = {
        ...cardsQueryControlRef.current,
        activeRequest: null,
      };

      const observationIdentity = observationIdentityRef.current;
      captureAppOperationError(error, {
        feature: "cards",
        operation: "cards_page_load",
        userId: observationIdentity.userId,
        workspaceId: activeWorkspace.workspaceId,
        installationId: observationIdentity.installationId,
        entityId: null,
      });
      showCapturedTechnicalError(error);
      setCardsQueryState((currentState) => ({
        ...currentState,
        isLoadingMore: false,
        errorMessage: t("appError.technicalError.message"),
      }));
    }
  }

  useEffect(() => {
    if (observedQueryIdentityRef.current !== cardsQueryIdentity) {
      observedQueryIdentityRef.current = cardsQueryIdentity;
      observedLocalReadVersionRef.current = localReadVersion;
      void resetCardsQuery(cardsQueryIdentity);
      return;
    }

    if (observedLocalReadVersionRef.current !== localReadVersion) {
      observedLocalReadVersionRef.current = localReadVersion;
      void refreshCardsQuery(cardsQueryIdentity);
    }
  }, [cardsQueryIdentity, localReadVersion]);

  useEffect(() => {
    if (pendingSearchWorkspaceRef.current === null) return;
    if (pendingSearchWorkspaceRef.current !== activeWorkspace?.workspaceId || !canTrackCardsSearch()) {
      cancelPendingSearch();
      return;
    }

    if (
      !isSearchSettled
      || searchText !== debouncedSearchText
      || normalizedSearchText === null
      || cardsQueryState.queryIdentity !== cardsQueryIdentity
    ) {
      return;
    }

    pendingSearchWorkspaceRef.current = null;
    track({
      name: "library_searched",
      screen: "cards",
      queryLength: Array.from(normalizedSearchText).length,
      resultCount: cardsQueryState.totalCount,
    });
  }, [activeWorkspace?.workspaceId, cancelPendingSearch, cardsQueryIdentity, cardsQueryState, debouncedSearchText, isSearchSettled, normalizedSearchText, searchText]);

  useEffect(() => {
    if (!isFilterPopoverOpen) {
      return;
    }

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") {
        return;
      }

      closeFilterPopoverWithoutApply();
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [closeFilterPopoverWithoutApply, isFilterPopoverOpen]);

  useEffect(() => {
    if (!isFilterPopoverOpen || filterTagsInputRef.current === null) {
      return;
    }

    filterTagsInputRef.current.focusInput();
  }, [isFilterPopoverOpen]);

  useEffect(() => {
    const scrollContainer = scrollContainerRef.current;
    const sentinel = loadMoreSentinelRef.current;
    if (scrollContainer === null || sentinel === null || cardsQueryState.nextCursor === null) {
      return;
    }

    const observer = new IntersectionObserver((entries) => {
      const firstEntry = entries[0];
      if (!firstEntry?.isIntersecting) {
        loadMoreSentinelIntersectionConsumedRef.current = false;
        return;
      }

      const currentControl = cardsQueryControlRef.current;
      if (
        loadMoreSentinelIntersectionConsumedRef.current
        || activeWorkspace === null
        || currentControl.queryIdentity !== cardsQueryIdentity
        || currentControl.nextCursor === null
        || currentControl.activeRequest !== null
      ) {
        return;
      }

      loadMoreSentinelIntersectionConsumedRef.current = true;
      void loadNextPage();
    }, {
      root: scrollContainer,
      rootMargin: "160px 0px",
    });

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [cardsQueryState.nextCursor, loadNextPage]);

  function handleCardRowClick(event: MouseEvent<HTMLTableRowElement>, cardId: string): void {
    if (
      event.defaultPrevented
      || event.button !== 0
      || event.metaKey
      || event.ctrlKey
      || event.shiftKey
      || event.altKey
      || (event.target instanceof Element && event.target.closest("a") !== null)
    ) {
      return;
    }

    navigate(workspacePath(`${cardsRoute}/${cardId}`));
  }

  function handleSortChange(sortKey: CardQuerySortKey): void {
    track({ name: "library_sorted", screen: "cards" });
    setSorts((currentSorts) => buildNextCardsTableSorts(currentSorts, sortKey));
    scrollContainerRef.current?.scrollTo({
      top: 0,
      behavior: "smooth",
    });
  }

  function renderSortableHeaderCell(sortKey: CardQuerySortKey, label: string): ReactElement {
    const sortPriority = getSortPriority(sorts, sortKey);
    const activeSort = sorts.find((sort) => sort.key === sortKey);

    return (
      <button
        type="button"
        className={`cards-header-button${sortPriority === null ? "" : " cards-header-button-active"}`}
        onClick={() => handleSortChange(sortKey)}
      >
        <span>{label}</span>
        {sortPriority === null ? null : (
          <span className="cards-header-sort-meta">
            <span className="cards-header-sort-priority">{sortPriority}</span>
            <span className="cards-header-sort-direction">{activeSort?.direction === "asc" ? "↑" : "↓"}</span>
          </span>
        )}
      </button>
    );
  }

  function handleFilterToggle(): void {
    if (isFilterPopoverOpen) {
      closeFilterPopoverWithoutApply();
      return;
    }

    setDraftCardFilter(cardFilter);
    setIsFilterPopoverOpen(true);
  }

  function handleFilterCancel(): void {
    closeFilterPopoverWithoutApply();
  }

  function handleFilterClear(): void {
    setDraftCardFilter(null);
  }

  function handleFilterApply(): void {
    const nextTags = filterTagsInputRef.current === null
      ? draftFilterValue.tags
      : filterTagsInputRef.current.flushDraft();
    const nextFilter = normalizeCardFilter({
      tags: nextTags,
    });
    const nextIdentity = buildCardsQueryIdentity(activeWorkspace?.workspaceId ?? null, normalizedSearchText, nextFilter, sorts);
    if (nextIdentity !== cardsQueryIdentity) {
      track({ name: "library_filtered", screen: "cards" });
    }
    setCardFilter(nextFilter);
    setDraftCardFilter(nextFilter);
    setIsFilterPopoverOpen(false);
  }

  const countLabel = hasActiveSearchOrFilter
    ? t("cardsScreen.counts.matches", { count: formatNumber(cardsQueryState.totalCount) })
    : t("cardsScreen.counts.total", { count: formatNumber(cardsQueryState.totalCount) });
  const filterButtonLabel = activeFilterDimensionCount === 0
    ? t("cardsScreen.filters.trigger")
    : t("cardsScreen.filters.triggerWithCount", { count: formatNumber(activeFilterDimensionCount) });
  const visibleCountLabel = isInitialCardsLoad && cardsLoadingSnapshot !== null
    ? t("cardsScreen.counts.total", { count: formatNumber(cardsLoadingSnapshot.totalCount) })
    : countLabel;

  return (
    <main className="container" data-testid="cards-screen">
      <section className="panel cards-panel">
        {cardsQueryState.errorMessage !== "" ? <p className="error-banner">{cardsQueryState.errorMessage}</p> : null}
        {cardsQueryState.errorMessage !== "" && cardsQueryState.hasLoaded === false ? (
          <button className="primary-btn cards-loading-retry-btn" type="button" onClick={() => void resetCardsQuery(cardsQueryIdentity)}>
            {t("common.retry")}
          </button>
        ) : null}
        <div className="screen-head cards-screen-head">
          <div>
            <h1 className="title">{t("cardsScreen.title")}</h1>
          </div>
          <div className="screen-actions">
            <span className="badge">{visibleCountLabel}</span>
            <Link
              className="primary-btn"
              to={workspacePath(`${cardsRoute}/new`)}
              data-testid="cards-new-card"
              onClick={() => track({ name: "card_create_started", entryPoint: "cards" })}
            >
              {t("cardForm.title.new")}
            </Link>
          </div>
        </div>

        <div className="cards-search-bar">
          <label className="cards-search-field">
            <span className="cards-search-label">{t("cardsScreen.search.label")}</span>
            <input
              type="search"
              name="cards-search"
              className="cards-search-input"
              placeholder={t("cardsScreen.search.placeholder")}
              value={searchText}
              data-testid="cards-search-input"
              onCompositionStart={(event) => {
                cancelPendingSearch();
                isSearchComposingRef.current = true;
                if (canTrackCardsSearch()) searchCompositionStartRef.current = event.currentTarget.value;
              }}
              onCompositionEnd={(event) => {
                isSearchComposingRef.current = false;
                const previousValue = searchCompositionStartRef.current;
                if (previousValue !== null) scheduleSearchAnalytics(event.currentTarget.value, previousValue);
              }}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setSearchText(value);
                if (isSearchComposingRef.current) return;
                if (normalizeCardsSearchText(value)?.toLowerCase() === normalizeCardsSearchText(searchText)?.toLowerCase()) return;
                scheduleSearchAnalytics(value, debouncedSearchText);
              }}
            />
          </label>
          <div ref={filterWrapRef} className="cards-filter-wrap">
            <span className="cards-search-label">{t("cardsScreen.filters.label")}</span>
            <button
              type="button"
              className={`ghost-btn cards-filter-trigger${cardFilter === null ? "" : " cards-filter-trigger-active"}`}
              aria-expanded={isFilterPopoverOpen}
              aria-haspopup="dialog"
              onClick={handleFilterToggle}
              data-testid="cards-filter-trigger"
            >
              <span>{filterButtonLabel}</span>
            </button>
            <AnchoredFloatingOverlay
              isOpen={isFilterPopoverOpen}
              referenceRef={filterWrapRef}
              floatingRef={filterPopoverRef}
              placement="bottom-end"
              viewportPaddingPx={16}
              offsetPx={10}
              minimumWidth={{ kind: "reference-or-pixels", pixels: 420 }}
              maxWidthPx={420}
              maxHeightPx={520}
              className="cards-filter-popover"
              id={null}
              role="dialog"
              ariaLabel={t("cardsScreen.filters.ariaLabel")}
              ariaLabelledBy={null}
              ariaDescribedBy={null}
              ariaModal={null}
            >
              <div className="cards-filter-section">
                <span className="deck-form-label">{t("cardsScreen.filters.tags")}</span>
                <CardTagsInput
                  ref={filterTagsInputRef}
                  value={draftFilterValue.tags}
                  suggestions={tagSuggestions}
                  placeholder={t("cardTags.inputPlaceholder")}
                  inputName="cards-filter-tags"
                  onChange={(nextTags) => setDraftCardFilter({
                    tags: nextTags,
                  })}
                  onEscape={handleFilterCancel}
                />
              </div>

              <p className="subtitle cards-filter-summary">{formatCardFilterSummary(normalizeCardFilter(draftFilterValue), t)}</p>

              <div className="cards-filter-actions">
                <button type="button" className="ghost-btn" onClick={handleFilterClear}>{t("cardsScreen.filters.actions.clear")}</button>
                <button type="button" className="ghost-btn" onClick={handleFilterCancel}>{t("common.cancel")}</button>
                <button
                  type="button"
                  className="primary-btn"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={handleFilterApply}
                >
                  {t("cardsScreen.filters.actions.apply")}
                </button>
              </div>
            </AnchoredFloatingOverlay>
          </div>
        </div>

        <div ref={scrollContainerRef} className="txn-scroll cards-scroll">
          <table className="txn-table cards-table">
            <thead>
              <tr>
                <th className="txn-th cards-header-th cards-col-front">{renderSortableHeaderCell("frontText", t("cardsScreen.table.front"))}</th>
                <th className="txn-th cards-header-th cards-col-status" scope="col">{t("common.status")}</th>
                <th className="txn-th cards-header-th cards-col-back">{renderSortableHeaderCell("backText", t("cardsScreen.table.back"))}</th>
                <th className="txn-th cards-header-th cards-col-tags">{renderSortableHeaderCell("tags", t("cardsScreen.table.tags"))}</th>
                <th className="txn-th cards-header-th cards-col-due">{renderSortableHeaderCell("dueAt", t("cardsScreen.table.due"))}</th>
                <th className="txn-th cards-header-th cards-col-reps">{renderSortableHeaderCell("reps", t("cardsScreen.table.reps"))}</th>
                <th className="txn-th cards-header-th cards-col-lapses">{renderSortableHeaderCell("lapses", t("cardsScreen.table.lapses"))}</th>
                <th className="txn-th cards-header-th cards-col-updated">{renderSortableHeaderCell("updatedAt", t("cardsScreen.table.updated"))}</th>
              </tr>
            </thead>
            <tbody>
              {isInitialCardsLoad ? (
                cardsLoadingSnapshot !== null && cardsLoadingSnapshot.rows.length > 0 ? (
                  cardsLoadingSnapshot.rows.map((card) => (
                    <tr key={card.cardId} className="txn-row cards-row cards-loading-row">
                      <td className="txn-cell cards-col-front cards-cell-multiline">
                        <span className="cards-loading-cell-text"><CardPreviewText text={card.frontText} /></span>
                      </td>
                      <td className="txn-cell cards-col-status">
                        {card.status === undefined ? null : t(`cardForm.status.${card.status}`)}
                      </td>
                      <td className="txn-cell cards-col-back cards-cell-multiline">
                        <span className="cards-loading-cell-text"><CardPreviewText text={card.backText === "" ? t("common.noBackText") : card.backText} /></span>
                      </td>
                      <td className="txn-cell cards-col-tags">
                        <span className="cards-loading-cell-text">{formatTagSummary(card.tags, t)}</span>
                      </td>
                      <td className="txn-cell txn-cell-mono cards-col-due">{formatNullableDateTime(card.dueAt, formatDateTime, t)}</td>
                      <td className="txn-cell txn-cell-mono cards-col-reps">{card.reps}</td>
                      <td className="txn-cell txn-cell-mono cards-col-lapses">{card.lapses}</td>
                      <td className="txn-cell txn-cell-mono cards-col-updated">{formatNullableDateTime(card.updatedAt, formatDateTime, t)}</td>
                    </tr>
                  ))
                ) : (
                  ["loading-1", "loading-2", "loading-3", "loading-4", "loading-5", "loading-6"].map((key) => (
                    <tr key={key} className="txn-row cards-row cards-loading-row" aria-hidden="true">
                      <td className="txn-cell cards-col-front"><span className="cards-loading-line cards-loading-line-wide" /></td>
                      <td className="txn-cell cards-col-status"><span className="cards-loading-line cards-loading-line-medium" /></td>
                      <td className="txn-cell cards-col-back"><span className="cards-loading-line cards-loading-line-wide" /></td>
                      <td className="txn-cell cards-col-tags"><span className="cards-loading-line cards-loading-line-medium" /></td>
                      <td className="txn-cell cards-col-due"><span className="cards-loading-line cards-loading-line-medium" /></td>
                      <td className="txn-cell cards-col-reps"><span className="cards-loading-line cards-loading-line-shortest" /></td>
                      <td className="txn-cell cards-col-lapses"><span className="cards-loading-line cards-loading-line-shortest" /></td>
                      <td className="txn-cell cards-col-updated"><span className="cards-loading-line cards-loading-line-medium" /></td>
                    </tr>
                  ))
                )
              ) : cardsQueryState.items.map((card) => (
                <tr
                  key={card.cardId}
                  className="txn-row cards-row"
                  data-testid="cards-row"
                  data-card-id={card.cardId}
                  data-card-front-text={card.frontText}
                  onClick={(event) => handleCardRowClick(event, card.cardId)}
                >
                  <td className="txn-cell cards-col-front cards-cell-multiline">
                    <Link className="cards-row-link" to={workspacePath(`${cardsRoute}/${card.cardId}`)} data-testid="cards-row-link">
                      <span className="cards-cell-multiline-display"><CardPreviewText text={card.frontText} /></span>
                    </Link>
                  </td>
                  <td className="txn-cell cards-col-status" data-testid="cards-row-status-cell">
                    <Link className="cards-row-link" to={workspacePath(`${cardsRoute}/${card.cardId}`)} tabIndex={-1}>
                      {t(`cardForm.status.${card.status}`)}
                    </Link>
                  </td>
                  <td className="txn-cell cards-col-back cards-cell-multiline">
                    <Link className="cards-row-link" to={workspacePath(`${cardsRoute}/${card.cardId}`)} tabIndex={-1}>
                      <span className="cards-cell-multiline-display"><CardPreviewText text={card.backText === "" ? t("common.noBackText") : card.backText} /></span>
                    </Link>
                  </td>
                  <td className="txn-cell cards-col-tags cards-tag-cell">
                    <Link className="cards-row-link" to={workspacePath(`${cardsRoute}/${card.cardId}`)} tabIndex={-1}>
                      {card.tags.length === 0 ? <span className="tag-value-empty">{t("common.noTags")}</span> : (
                        <span className="tag-value-list">
                          {card.tags.map((tag) => (
                            <span key={tag} className="tag-chip tag-chip-readonly">
                              <span className="tag-chip-label">{tag}</span>
                            </span>
                          ))}
                        </span>
                      )}
                    </Link>
                  </td>
                  <td className="txn-cell txn-cell-mono cards-col-due">
                    <Link className="cards-row-link" to={workspacePath(`${cardsRoute}/${card.cardId}`)} tabIndex={-1}>
                      {formatNullableDateTime(card.dueAt, formatDateTime, t)}
                    </Link>
                  </td>
                  <td className="txn-cell txn-cell-mono cards-col-reps" data-testid="cards-row-reps-cell">
                    <Link className="cards-row-link" to={workspacePath(`${cardsRoute}/${card.cardId}`)} tabIndex={-1}>{card.reps}</Link>
                  </td>
                  <td className="txn-cell txn-cell-mono cards-col-lapses">
                    <Link className="cards-row-link" to={workspacePath(`${cardsRoute}/${card.cardId}`)} tabIndex={-1}>{card.lapses}</Link>
                  </td>
                  <td className="txn-cell txn-cell-mono cards-col-updated">
                    <Link className="cards-row-link" to={workspacePath(`${cardsRoute}/${card.cardId}`)} tabIndex={-1}>
                      {formatNullableDateTime(card.updatedAt, formatDateTime, t)}
                    </Link>
                  </td>
                </tr>
              ))}
              {isInitialCardsLoad ? null : cardsQueryState.items.length === 0 ? (
                <tr>
                  <td className="txn-cell txn-empty" colSpan={8}>
                    {cardsQueryState.totalCount === 0 && hasActiveSearchOrFilter === false
                      ? t("cardsScreen.empty.noCards")
                      : t("cardsScreen.empty.noMatches")}
                  </td>
                </tr>
              ) : null}
              {cardsQueryState.nextCursor !== null ? (
                <tr ref={loadMoreSentinelRef} className="cards-load-more-row" aria-hidden="true">
                  <td className="txn-cell" colSpan={8}>
                    {cardsQueryState.isLoadingMore ? t("cardsScreen.loadingMore") : ""}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
