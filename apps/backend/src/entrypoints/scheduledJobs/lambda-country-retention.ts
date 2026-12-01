import { initializeBackendSentry, wrapBackendHandler } from "../../observability/sentry";
import { runCountryRetention } from "./countryRetention";

initializeBackendSentry("country-retention");

export const handler = wrapBackendHandler(runCountryRetention);
