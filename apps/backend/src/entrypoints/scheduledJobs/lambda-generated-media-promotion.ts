import { initializeBackendSentry, wrapBackendHandler } from "../../observability/sentry";
import { runGeneratedMediaPromotion } from "./generatedMediaPromotion";

initializeBackendSentry("generated-media-promotion");

export const handler = wrapBackendHandler(runGeneratedMediaPromotion);
