/**
 * Card image assets for agent surfaces: bring a caller's image into the workspace, put it on a card,
 * see what a card shows, and take a reference off again. Nothing here is registered as a tool; a
 * surface binds these to its own tool specs and passes the actor it authenticated.
 */
export {
  attachCardImage,
  computeCardImageRevision,
  DEFAULT_CARD_IMAGE_SERVICE_DEPENDENCIES,
  defaultCardImageSide,
  listCardImages,
  removeCardImage,
} from "./service";
export type {
  AttachCardImageInput,
  AttachCardImageResult,
  CardImageMetadata,
  CardImageReadScope,
  CardImageServiceDependencies,
  CardImageStatus,
  CardImageTrustedScope,
  CardImageView,
  CardImageWriteAction,
  ListCardImagesInput,
  ListCardImagesResult,
  RemoveCardImageInput,
  RemoveCardImageResult,
} from "./service";

export {
  beginCardImageUpload,
  cardImageUploadMimeTypes,
  completeCardImageUpload,
  decodeBoundedCardImageBase64,
  DEFAULT_CARD_IMAGE_UPLOAD_DEPENDENCIES,
  maximumCardImageUploadBytes,
  uploadCardImageFromBase64,
} from "./upload";
export type {
  BeginCardImageUploadInput,
  BeginCardImageUploadResult,
  CardImageAssetSummary,
  CardImageUploadDependencies,
  CardImageUploadInstruction,
  CardImageUploadPartPresignRequest,
  CardImageUploadRequestContext,
  CardImageUploadSessionCompleteRequest,
  CardImageUploadSessionCreateRequest,
  CompleteCardImageUploadInput,
  UploadCardImageFromBase64Input,
} from "./upload";

export {
  attachManagedImageToCardText,
  cardImageAltTextMaximumCodePoints,
  expectManagedImagePosition,
  listManagedImageOccurrences,
  normalizeCardImageAltText,
  removeManagedImageFromCardText,
} from "./markdown";
export type {
  AttachManagedImageToCardTextInput,
  AttachManagedImageToCardTextResult,
  ManagedImageOccurrence,
  ManagedImagePlacement,
  RemoveManagedImageFromCardTextInput,
  RemoveManagedImageFromCardTextResult,
} from "./markdown";
