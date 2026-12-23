import { randomUUID } from "node:crypto";
import { createCountryLookupFailureReporter } from "../geolocation/countryLookupFailure";
import {
  getDirectRequestCountryLookup,
  getDirectRequestNetworkAsnLookup,
} from "../geolocation/requestCountry";
import { Hono } from "hono";
import { isAutomatedUserAgent } from "../productAnalytics/automatedClient";
import {
  parseClientHintChromiumMajor,
  parseUserAgentChromeMajor,
} from "../productAnalytics/browserVersion";
import {
  isProductAnalyticsEventIdVersionValid,
  productAnalyticsSchemaVersion,
  readProductAnalyticsClientPlatform,
  type ProductAnalyticsClientReportablePlatform,
} from "../productAnalytics/catalog";
import {
  captureBatchViolation,
  captureContractViolations,
} from "../productAnalytics/contractViolationReporting";
import {
  validateProductAnalyticsBatch,
  type ProductAnalyticsBatchValidation,
} from "../productAnalytics/validation";
import { runAnalyticsIngestLookup } from "../productAnalytics/ingestLookup";
import { insertProductAnalyticsClientBatch } from "../productAnalytics/writer";
import type {
  ClientProductAnalyticsEventRow,
  ProductAnalyticsEventRow,
  ProductAnalyticsIdentityLink,
  ProductAnalyticsInstallationObservation,
  ProductAnalyticsRejectedEvent,
  ProductAnalyticsTrustLevel,
  ValidatedProductAnalyticsEvent,
} from "../productAnalytics/types";
import { HttpError } from "../shared/errors";
import { loadRequestContextFromRequest, type RequestContext } from "../server/requestContext";
import { parseJsonBodyWithByteLimit } from "../server/requestParsing";
import { createBackendFailureDetails } from "../server/logging";
import {
  addBackendBreadcrumb,
  createBackendObservationScope,
  normalizeCaughtError,
  type BackendObservationScope,
} from "../observability/sentry";
import { reportBackendExceptionOrBreadcrumb } from "../observability/reporting";
import type { AppEnv } from "../server/app";

type ProductAnalyticsRoutesOptions = Readonly<{
  allowedOrigins: ReadonlyArray<string>;
  loadRequestContextFromRequestFn?: typeof loadRequestContextFromRequest;
  insertProductAnalyticsClientBatchFn?: typeof insertProductAnalyticsClientBatch;
}>;

type ProductAnalyticsIngestEnvelope = Readonly<{
  accepted: number;
  rejected: ReadonlyArray<ProductAnalyticsRejectedEvent>;
}>;

// The batch cap is what bounds the response: the envelope schema caps events at
// productAnalyticsBatchEventLimit and validateProductAnalyticsBatch refuses an overflowing batch as
// a whole with a 400, so an oversized batch carries no rejection objects at all and an adjudicated
// one carries at most one per event in that cap. This cap bounds the request instead, so a body
// that would never reach validation is refused before it is read.
const productAnalyticsJsonBodyMaxBytes = 256 * 1024;
const analyticsBodyTooLargeCode = "ANALYTICS_BODY_TOO_LARGE";

// x-client-version is client-chosen text that reaches both an append-only column anonymization
// deliberately keeps and a Sentry fingerprint slot, so one shape governs both instead of a loose
// one for storage and a tight one for reporting. Every released client reports the shared marketing
// version and nothing else: apps/web/package.json, APP_MARKETING_VERSION in
// apps/ios/Flashcards/Config/Base.xcconfig, and versionName in apps/android/app/build.gradle.kts
// are all a plain numeric MAJOR.MINOR.PATCH, and every published tag has that shape too. A header
// outside it is recorded as absent rather than stored verbatim, which closes a free-text channel
// into a permanent row, and collapses onto one fingerprint token instead of opening a Sentry issue
// per spelling.
const clientAppVersionPattern = /^[0-9]{1,4}(?:\.[0-9]{1,4}){0,2}$/u;

// A link row is carried once per (anonymousId, userId) pair this container has already stored, so an
// ordinary batch from a signed-in device does not pay a second statement for a link that exists.
// Containers are many, so this is a cost control and not a correctness guarantee: the writer's
// conflict on (anonymous_id, user_id) is what keeps the table free of duplicates. Overflow evicts
// the least recently linked pair rather than clearing the set.
const identityLinkStoredPairsLimit = 500;
const identityLinkStoredPairs = new Set<string>();

type ProductAnalyticsRequestFacts = Readonly<{
  platform: ProductAnalyticsClientReportablePlatform | null;
  appVersion: string | null;
}>;

// One reporter per lookup site; the shape and the reason are in ../geolocation/countryLookupFailure.ts.
const reportCountryLookupFailure = createCountryLookupFailureReporter();
const reportNetworkAsnLookupFailure = createCountryLookupFailureReporter();

function createProductAnalyticsScope(
  requestId: string,
  route: string,
  method: string,
  userId: string | null,
  workspaceId: string | null,
  clientAppVersion: string | null,
  clientPlatform: string | null,
): BackendObservationScope {
  return createBackendObservationScope(
    "backend-api",
    requestId,
    route,
    method,
    userId,
    workspaceId,
    null,
    null,
    null,
    clientAppVersion,
    clientPlatform,
  );
}

// api_key is a bot transport with no product surface to instrument. Rejecting none is load-bearing
// rather than hygiene: analytics.product_events.user_id is UUID and the writer casts to uuid[],
// while transport "none" carries the literal id 'local' from the local-development auth bypass, so
// this check is what stands between that id and a Postgres 22P02.
function isProductAnalyticsTransportAccepted(requestContext: RequestContext): boolean {
  return requestContext.transport === "bearer"
    || requestContext.transport === "session"
    || requestContext.transport === "guest";
}

function assertProductAnalyticsTransport(requestContext: RequestContext): void {
  if (isProductAnalyticsTransportAccepted(requestContext)) {
    return;
  }

  throw new HttpError(
    403,
    "This endpoint requires Guest, Bearer, or Session authentication.",
    "ANALYTICS_HUMAN_AUTH_REQUIRED",
  );
}

function toTrustLevel(requestContext: RequestContext): ProductAnalyticsTrustLevel {
  return requestContext.transport === "guest" ? "guest_client" : "authenticated_client";
}

// The request context is assigned before the transport assert runs, so a request refused for
// arriving on api_key or none still reaches the failure path carrying one. toTrustLevel answers
// authenticated_client for every non-guest transport, and product_events_trust_level_valid reserves
// that value for bearer and session, so a transport that never passed the assert is reported as
// unknown instead of as the level it was refused for not having.
function toFailureTrustLevel(requestContext: RequestContext | null): string {
  if (requestContext === null || !isProductAnalyticsTransportAccepted(requestContext)) {
    return "unknown";
  }

  return toTrustLevel(requestContext);
}

// app_version is retained for the lifetime of the row, so it is bound to a version shape instead of
// storing whatever the header carried. A build string outside that shape is recorded as absent.
function readClientAppVersion(clientAppVersion: string | null): string | null {
  if (clientAppVersion === null) {
    return null;
  }

  const appVersion = clientAppVersion.trim();
  return clientAppVersionPattern.test(appVersion) ? appVersion : null;
}

async function parseProductAnalyticsBody(request: Request): Promise<unknown> {
  return parseJsonBodyWithByteLimit(
    request,
    productAnalyticsJsonBodyMaxBytes,
    "Analytics batch is too large. Send fewer events per request.",
    analyticsBodyTooLargeCode,
  );
}

// An occurred_at_out_of_window rejection means a device clock rather than a client off contract, so
// the clock signal is routed to its own alarm. A retired_event_name rejection is an expected queued
// remnant from an older client. Both remain ordinary rejections but are excluded from the broken-
// contract signal and Sentry; every other rejection reason still represents a current violation.
function countOutOfWindowRejections(
  rejected: ReadonlyArray<ProductAnalyticsRejectedEvent>,
): number {
  return rejected.filter((event) => event.reason === "occurred_at_out_of_window").length;
}

function countContractRejections(
  rejected: ReadonlyArray<ProductAnalyticsRejectedEvent>,
): number {
  return rejected.filter(
    (event) => event.reason !== "occurred_at_out_of_window" && event.reason !== "retired_event_name",
  ).length;
}

function toIdentityLinkPairKey(anonymousId: string, userId: string): string {
  return `${anonymousId}|${userId}`;
}

function rememberStoredIdentityLinkPair(pairKey: string): void {
  identityLinkStoredPairs.delete(pairKey);
  if (identityLinkStoredPairs.size >= identityLinkStoredPairsLimit) {
    const oldestPairKey = identityLinkStoredPairs.values().next().value;
    if (oldestPairKey !== undefined) {
      identityLinkStoredPairs.delete(oldestPairKey);
    }
  }

  identityLinkStoredPairs.add(pairKey);
}

// The client never sends an identify call: an authenticated request that already carries the
// device's pre-sign-in id is the link, derived from fields the server trusts on its own. A guest
// request has no account to link the device to yet.
//
// anonymousId is an unverified client value and analytics.identity_links has no way to dedupe a
// value the caller varies on every request, so a link is derived only for a batch that actually
// produced event rows. A body with an empty events array and a fresh random anonymousId therefore
// writes nothing, and an ordinary repeat batch carries no link statement at all.
function createIngestIdentityLink(
  anonymousId: string | null,
  eventRowCount: number,
  requestContext: RequestContext,
): ProductAnalyticsIdentityLink | null {
  if (anonymousId === null || eventRowCount === 0) {
    return null;
  }

  if (requestContext.transport !== "bearer" && requestContext.transport !== "session") {
    return null;
  }

  if (identityLinkStoredPairs.has(toIdentityLinkPairKey(anonymousId, requestContext.userId))) {
    return null;
  }

  return {
    linkId: randomUUID(),
    anonymousId,
    userId: requestContext.userId,
    // The pair is a claim this request carried rather than something the backend watched happen, so
    // it never outranks the link a guest upgrade writes for the same pair.
    source: "authenticated_client",
  };
}

// The same request facts the credential-free collector stores, derived once per batch and stamped
// on every row of it; what each column means is in db/migrations/0228_app_event_bot_evidence.sql
// and, for country, db/migrations/0240_app_event_request_country.sql.
async function addProductAnalyticsRequestBotEvidence(
  rows: ReadonlyArray<ProductAnalyticsEventRow>,
  platform: ProductAnalyticsClientReportablePlatform | null,
  userAgent: string | null,
  clientHintUserAgent: string | null,
  scope: BackendObservationScope,
): Promise<ReadonlyArray<ClientProductAnalyticsEventRow>> {
  const countryLookup = getDirectRequestCountryLookup();
  const country = countryLookup === null
    ? null
    : await runAnalyticsIngestLookup(countryLookup, (errorMessage) => reportCountryLookupFailure({
      action: "analytics_events_country_lookup_failed",
      message: "Analytics batch country lookup failed; the batch is refused so its client retries it.",
      scope,
      details: { errorMessage },
    }));
  const networkAsnLookup = getDirectRequestNetworkAsnLookup();
  const networkAsn = networkAsnLookup === null
    ? null
    : await runAnalyticsIngestLookup(networkAsnLookup, (errorMessage) => reportNetworkAsnLookupFailure({
      action: "analytics_events_network_asn_lookup_failed",
      message: "Analytics batch network ASN lookup failed; the batch is refused so its client retries it.",
      scope,
      details: { errorMessage },
    }));

  // Only a browser's User-Agent is classified: the marker list matches okhttp, the HTTP library the
  // Android app itself sends, so a native row would be marked for being the app.
  const automatedClient = platform === "web" ? isAutomatedUserAgent(userAgent) : null;
  const userAgentChromeMajor = parseUserAgentChromeMajor(userAgent);
  const clientHintChromiumMajor = parseClientHintChromiumMajor(clientHintUserAgent);
  return rows.map((row) => ({
    ...row,
    country,
    automatedClient,
    networkAsn,
    userAgentChromeMajor,
    clientHintChromiumMajor,
  }));
}

function toProductAnalyticsEventRow(
  event: ValidatedProductAnalyticsEvent,
  validation: ProductAnalyticsBatchValidation,
  requestContext: RequestContext,
  facts: ProductAnalyticsRequestFacts,
  serverReceivedAt: Date,
  requestId: string,
): ProductAnalyticsEventRow {
  return {
    eventId: event.eventId,
    schemaVersion: productAnalyticsSchemaVersion,
    eventName: event.eventName,
    origin: "client",
    backfillId: null,
    clientOccurredAt: event.clientOccurredAt,
    clientSentAt: validation.clientSentAt,
    serverReceivedAt,
    occurredAt: event.occurredAt,
    userId: requestContext.userId,
    subjectUserId: requestContext.subjectUserId,
    authTransport: requestContext.transport,
    trustLevel: toTrustLevel(requestContext),
    guestSessionId: requestContext.guestSessionId,
    workspaceId: requestContext.selectedWorkspaceId,
    anonymousId: validation.anonymousId,
    sessionId: validation.sessionId,
    platform: facts.platform,
    appVersion: facts.appVersion,
    osVersion: validation.context.osVersion,
    deviceModel: validation.context.deviceModel,
    osName: validation.context.osName,
    deviceType: validation.context.deviceType,
    deviceLocale: validation.context.deviceLocale,
    timezone: validation.context.timezone,
    country: null,
    networkState: event.networkState,
    uiLocale: event.uiLocale,
    screen: event.screen,
    eventProperties: event.properties,
    experimentAssignments: event.experimentAssignments,
    requestId,
    // details records how a row was derived, and a client-origin row was not derived from anything.
    // The ingest path has no field that could set it and must never gain one:
    // product_events_details_client_shape refuses a client row that carries it, and the column
    // survives account anonymization untouched, which is exactly what a client-writable free-form
    // column must never do.
    details: null,
  };
}

// The tighter per-method throttle and all three ProductAnalyticsIngest* alarms hang off the concrete
// /analytics/events resource in infra/aws/lib/gateways/api-gateway.ts, and POST /v1/analytics/events/
// matches none of it: the trailing slash falls through to the /analytics/{proxy+} ANY method, where
// only the stage-wide limit applies and where the alarms, published under the {proxy+} resource
// dimension, cannot see the request at all. This endpoint ships no per-identity rate limiting, so
// that throttle and those alarms are its compensating control and a trailing slash would defeat all
// four at once. This handler is the only layer that sees the raw path, so it serves the exact path
// and refuses the trailing-slash form rather than serving it unthrottled and unmonitored. The
// app-wide strict: false setting stays as it is: changing it would alter routing for every other
// route in the service. It is also why req.path cannot be used here - it is already normalized -
// while the raw request URL still carries the slash the gateway routed on.
function hasTrailingSlashRequestPath(request: Request): boolean {
  return new URL(request.url).pathname.endsWith("/");
}

export function createProductAnalyticsRoutes(options: ProductAnalyticsRoutesOptions): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const loadRequestContextFromRequestFn = options.loadRequestContextFromRequestFn ?? loadRequestContextFromRequest;
  const insertProductAnalyticsClientBatchFn = options.insertProductAnalyticsClientBatchFn
    ?? insertProductAnalyticsClientBatch;

  // Events are written on the request that carried them and nothing is retried inside it: the client
  // owns a durable queue and redelivers, and turning a database hiccup into a long-running Lambda
  // invocation is the failure mode this endpoint exists to avoid.
  app.post("/analytics/events", async (context) => {
    if (hasTrailingSlashRequestPath(context.req.raw)) {
      throw new HttpError(
        404,
        "Not found. Post analytics batches to /v1/analytics/events without a trailing slash.",
        "ANALYTICS_ROUTE_NOT_FOUND",
      );
    }

    const requestId = context.get("requestId");
    const facts: ProductAnalyticsRequestFacts = {
      platform: readProductAnalyticsClientPlatform(context.get("clientPlatform")),
      appVersion: readClientAppVersion(context.get("clientAppVersion")),
    };
    let requestContext: RequestContext | null = null;
    let validation: ProductAnalyticsBatchValidation | null = null;
    let rejected: ReadonlyArray<ProductAnalyticsRejectedEvent> = [];
    let rows: ReadonlyArray<ProductAnalyticsEventRow> = [];

    try {
      // The one surface a `web` guest credential may reach. Everywhere else the default-deny gate in
      // server/requestContext.ts refuses it, which is what keeps a token every signed-out visitor
      // holds in localStorage from reaching AI quota, sync, or any account surface.
      const loadedContext = await loadRequestContextFromRequestFn(
        context.req.raw,
        options.allowedOrigins,
        { allowWebGuestPlatform: true },
      );
      requestContext = loadedContext.requestContext;
      assertProductAnalyticsTransport(loadedContext.requestContext);

      const body = await parseProductAnalyticsBody(context.req.raw);
      // Stamped here rather than at the top of the handler: this is the anchor every occurred_at in
      // the batch is skew-corrected against, and authentication ahead of it can take seconds on a
      // cold start through Cognito JWKS verification, the profile check, and the session CSRF
      // secret fetch. Stamping before that would shift every row of an append-only table earlier by
      // the whole authentication latency, on the column analytics queries group by.
      const serverReceivedAt = new Date();
      const batch = validateProductAnalyticsBatch(body, serverReceivedAt, facts.platform);
      validation = batch;

      const acceptedEvents: Array<ValidatedProductAnalyticsEvent> = [];
      const rejectedEvents: Array<ProductAnalyticsRejectedEvent> = [...batch.rejected];
      // Keyed by the rejection this check produced rather than by its event id: validation already
      // rejects a repeated event id as duplicate_event_id, and a batch that repeats one non-v7 id
      // carries both rejections for the same id. Keying by id would report the duplicate as a
      // version violation too, which is a wrong reading of the only signal this endpoint produces.
      const versionPinnedRejections = new Set<ProductAnalyticsRejectedEvent>();
      for (const event of batch.accepted) {
        if (isProductAnalyticsEventIdVersionValid(event.eventId)) {
          acceptedEvents.push(event);
          continue;
        }

        const rejection: ProductAnalyticsRejectedEvent = {
          eventId: event.eventId,
          reason: "invalid_event",
        };
        versionPinnedRejections.add(rejection);
        rejectedEvents.push(rejection);
      }

      rejected = rejectedEvents;
      rows = acceptedEvents.map((event) => toProductAnalyticsEventRow(
        event,
        batch,
        loadedContext.requestContext,
        facts,
        serverReceivedAt,
        requestId,
      ));

      const scope = createProductAnalyticsScope(
        requestId,
        context.req.path,
        context.req.method,
        loadedContext.requestContext.userId,
        loadedContext.requestContext.selectedWorkspaceId,
        context.get("clientAppVersion"),
        context.get("clientPlatform"),
      );
      // Adjudication is finished by this point and the capture reads no write state, so it runs
      // before the write rather than after it. A broken client release and a database incident are
      // independent signals, and running this after the write would silence the first for exactly
      // the batches that arrive during the second, which is when both are most wanted.
      captureContractViolations(
        rejected,
        versionPinnedRejections,
        body,
        facts,
        loadedContext.requestContext.transport,
        scope,
      );

      // A person who switched product analytics off stores nothing they report themselves. The
      // switch is read from the credential this request authenticated with - the account for a
      // signed-in person, the guest session for a guest - so a stale client that keeps sending is
      // refused here rather than trusted to stop. Only an explicit false is an opt-out: null is
      // "never answered", which reads as on, and that is every credential until a client writes the
      // preference.
      //
      // Dropped before the events, the identity link and the installation profile are written, so
      // an opted-out batch leaves nothing behind, not even the anonymous-id-to-account link it
      // carried. The batch is still validated and still answered with its rejections, and the
      // accepted count stays the number of events this request took responsibility for, so a client
      // released before this switch existed retires its queue instead of redelivering a batch that
      // will never be stored. Nothing already stored is removed: this stops future collection only.
      //
      // Error and crash reporting and the server-derived facts in ../productAnalytics/serverFacts/
      // are outside the switch and are not affected here.
      if (loadedContext.requestContext.preferences.productAnalyticsEnabled === false) {
        addBackendBreadcrumb({
          action: "analytics_events_ingest_analytics_off_dropped",
          scope,
          details: {
            statusCode: 200,
            authTransport: loadedContext.requestContext.transport,
            trustLevel: toTrustLevel(loadedContext.requestContext),
            platform: facts.platform,
            appVersion: facts.appVersion,
            eventCount: rows.length + rejected.length,
            acceptedCount: rows.length,
            rejectedCount: rejected.length,
            outOfWindowCount: countOutOfWindowRejections(rejected),
            contractRejectedCount: countContractRejections(rejected),
            // The whole difference this rule makes: the batch was accepted and stored nowhere.
            // acceptedCount above is the count of events dropped by it.
            storedCount: 0,
            identityLinked: null,
          },
        });

        return context.json({
          accepted: rows.length,
          rejected,
        } satisfies ProductAnalyticsIngestEnvelope);
      }

      // An installation that declared itself automation stores nothing, whichever way its events
      // reach the backend: the server-derived producers drop its facts
      // (../productAnalytics/serverFacts/), and its own uploads stop here, before the events, the
      // identity link and the installation profile are written. The batch is still validated and
      // still answered with its rejections, and the accepted count stays the number of events this
      // request took responsibility for, so the client's durable queue retires them instead of
      // redelivering a batch that will never be stored.
      if (batch.isAutomation) {
        addBackendBreadcrumb({
          action: "analytics_events_ingest_automation_dropped",
          scope,
          details: {
            statusCode: 200,
            authTransport: loadedContext.requestContext.transport,
            trustLevel: toTrustLevel(loadedContext.requestContext),
            platform: facts.platform,
            appVersion: facts.appVersion,
            eventCount: rows.length + rejected.length,
            acceptedCount: rows.length,
            rejectedCount: rejected.length,
            outOfWindowCount: countOutOfWindowRejections(rejected),
            contractRejectedCount: countContractRejections(rejected),
            // The whole difference this rule makes: the batch was accepted and stored nowhere.
            storedCount: 0,
            identityLinked: null,
          },
        });

        return context.json({
          accepted: rows.length,
          rejected,
        } satisfies ProductAnalyticsIngestEnvelope);
      }

      const identityLink = createIngestIdentityLink(
        batch.anonymousId,
        rows.length,
        loadedContext.requestContext,
      );
      const installation: ProductAnalyticsInstallationObservation | null =
        rows.length === 0 || batch.anonymousId === null || facts.platform === null
          ? null
          : {
            anonymousId: batch.anonymousId,
            platform: facts.platform,
            userId: loadedContext.requestContext.userId,
            guestSessionId: loadedContext.requestContext.guestSessionId,
            appVersion: facts.appVersion,
            context: batch.context,
            observedAt: serverReceivedAt,
            // Old auth relays send no device context, including during a mixed-version rollout.
            countryLookup: Object.values(batch.context).some((value) => value !== null && value !== "")
              ? getDirectRequestCountryLookup()
              : null,
          };
      // A batch that accepted no event stores none, so a lookup outage must not refuse it.
      const clientRows = rows.length === 0
        ? []
        : await addProductAnalyticsRequestBotEvidence(
          rows,
          facts.platform,
          context.req.header("user-agent") ?? null,
          context.req.header("sec-ch-ua") ?? null,
          scope,
        );
      const stored = await insertProductAnalyticsClientBatchFn(clientRows, identityLink, installation);
      if (identityLink !== null) {
        rememberStoredIdentityLinkPair(
          toIdentityLinkPairKey(identityLink.anonymousId, identityLink.userId),
        );
      }

      const outOfWindowCount = countOutOfWindowRejections(rejected);
      const contractRejectedCount = countContractRejections(rejected);
      addBackendBreadcrumb({
        action: "analytics_events_ingest",
        scope,
        details: {
          statusCode: 200,
          authTransport: loadedContext.requestContext.transport,
          trustLevel: toTrustLevel(loadedContext.requestContext),
          platform: facts.platform,
          appVersion: facts.appVersion,
          eventCount: rows.length + rejected.length,
          acceptedCount: rows.length,
          rejectedCount: rejected.length,
          outOfWindowCount,
          contractRejectedCount,
          storedCount: stored.storedEventCount,
          // null when this batch carried no link statement, false when the pair was already linked.
          identityLinked: identityLink === null ? null : stored.storedIdentityLinkCount > 0,
        },
      });

      return context.json({
        accepted: rows.length,
        rejected,
      } satisfies ProductAnalyticsIngestEnvelope);
    } catch (error) {
      const scope = createProductAnalyticsScope(
        requestId,
        context.req.path,
        context.req.method,
        requestContext === null ? null : requestContext.userId,
        requestContext === null ? null : requestContext.selectedWorkspaceId,
        context.get("clientAppVersion"),
        context.get("clientPlatform"),
      );
      const authTransport = requestContext === null ? "unknown" : requestContext.transport;
      captureBatchViolation(error, facts, authTransport, scope);
      const failedOutOfWindowCount = countOutOfWindowRejections(rejected);
      const failedContractRejectedCount = countContractRejections(rejected);
      const details = {
        authTransport,
        trustLevel: toFailureTrustLevel(requestContext),
        platform: facts.platform,
        appVersion: facts.appVersion,
        eventCount: validation === null ? null : validation.accepted.length + validation.rejected.length,
        acceptedCount: rows.length,
        rejectedCount: rejected.length,
        outOfWindowCount: failedOutOfWindowCount,
        contractRejectedCount: failedContractRejectedCount,
        storedCount: null,
        identityLinked: null,
        ...createBackendFailureDetails(error),
      };
      reportBackendExceptionOrBreadcrumb(
        error,
        { action: "analytics_events_ingest_error", error: normalizeCaughtError(error), scope, details },
        { action: "analytics_events_ingest_error", scope, details },
      );
      throw error;
    }
  });

  return app;
}
