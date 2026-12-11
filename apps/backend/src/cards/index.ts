/**
 * Card domain barrel. Review persistence and persisted FSRS state validation
 * live in ./review; ./review/fsrs.ts::getInvalidFsrsStateReason holds the
 * persisted card-state invariants.
 */
export type {
  AppendManagedImageToCardSideInput,
  AppendManagedImageToCardSideResult,
  AppendPendingManagedImageToCardSideResult,
  BulkCreateCardItem,
  BulkDeleteCardItem,
  BulkDeleteCardsResult,
  BulkUpdateCardItem,
  Card,
  CardFilter,
  CardMetadata,
  CardMutationMetadata,
  CardMutationResult,
  CardSourceMetadata,
  CardListPage,
  CardQuerySort,
  CardQuerySortDirection,
  CardQuerySortKey,
  CardSnapshotInput,
  CardTextSide,
  CreateCardInput,
  DeckSummary,
  OnboardingDemoMetadata,
  QueryCardsInput,
  QueryCardsPage,
  ReviewEvent,
  ReviewEventAppendResult,
  ReviewHistoryItem,
  ReviewHistoryPage,
  ReviewResult,
  SubmitReviewInput,
  UpdateCardInput,
  WorkspaceTagSummary,
  WorkspaceTagsSummary,
} from "./types";
export type { CardStatus } from "./status";

export {
  normalizeCardFilter,
  parseCardFilterInput,
} from "./filters";

export {
  appendManagedImageToCardSideInExecutor,
  appendManagedImageToCardText,
  createManagedImageRestoreLedger,
  appendPendingManagedImageToCardSideInExecutor,
  buildManagedImageMarkdownReference,
  hasPendingManagedImageOnCardSideInExecutor,
  isManagedImageSettlementConflictError,
  managedImageMarkdownComplexitySettlementConflictCode,
  ManagedImageMarkdownComplexitySettlementConflictError,
  markPendingManagedImageFailedOnCardSideInExecutor,
  markPendingManagedImageReadyOnCardSideInExecutor,
  PendingManagedImageSettlementConflictError,
} from "./managedMedia";

export type {
  ManagedImageRestoreLedger,
  ManagedImageSettlementConflictError,
} from "./managedMedia";

export {
  applyCardStatusInExecutor,
  createCard,
  createCards,
  createCardInExecutor,
  createSqlCardInExecutor,
  deleteCard,
  deleteCards,
  deleteCardInExecutor,
  updateCard,
  updateCards,
  updateCardInExecutor,
} from "./mutations";

export {
  upsertCardSnapshot,
  upsertCardSnapshotInExecutor,
} from "./snapshotWrites";

export {
  getCard,
  getCards,
  listCards,
  listCardsByIdsIfPageCursorIsExact,
  listCardsByIdsInExecutor,
  listCardsInExecutor,
  listWorkspaceTagsMatchingKeys,
  listWorkspaceTagsSummary,
  queryCardsPage,
  searchCards,
  summarizeDeckState,
} from "./queries";

export {
  assertConsistentFsrsState,
  appendReviewEventSnapshotInExecutor,
  getInvalidFsrsStateReason,
  listReviewHistoryPage,
  submitReview,
} from "./review";
