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
