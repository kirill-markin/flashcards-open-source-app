import { Hono } from "hono";
import { requireAdminRequest, type AdminRequestContext } from "../admin/authz";
import { parseChartAnnotationFilters, parseChartAnnotationId, readChartAnnotationInput } from "../admin/chartAnnotationInput";
import { createChartAnnotation, deleteChartAnnotation, listChartAnnotations, updateChartAnnotation } from "../admin/chartAnnotations";
import { executeAdminQuery } from "../admin/query";
import { adminQueryTag, cancelAdminQueries } from "../admin/queryCancellation";
import { expectRecord, expectUuidString, parseJsonBodyWithByteLimit } from "../server/requestParsing";
import { loadAdminFirstLaunchSnapshotFromS3 } from "../globalMetrics/storage";
import { isFirstLaunchFunnelStepId, type FirstLaunchFunnelStepId } from "../levelOneReports/firstLaunchProgress";
import { adminFirstLaunchSnapshotNotReadyCode } from "../levelOneReports/firstLaunchSnapshot";
import { createBackendObservationScope } from "../observability/sentry";
import { HttpError } from "../shared/errors";
import { getSessionCsrfToken } from "../auth/requestSecurity";
import type { AppEnv } from "../server/app";

type AdminRoutesOptions = Readonly<{
  maxAdminQueryBodyBytes?: number;
  allowedOrigins: ReadonlyArray<string>;
  requireAdminRequestFn?: (
    request: Request,
    allowedOrigins: ReadonlyArray<string>,
  ) => Promise<AdminRequestContext>;
  executeAdminQueryFn?: typeof executeAdminQuery;
  now?: () => Date;
}>;

const defaultMaxAdminQueryBodyBytes = 100_000;
const chartAnnotationsPath = "/admin/chart-annotations";
const chartAnnotationPath = `${chartAnnotationsPath}/:annotationId` as const;

async function parseAdminQueryRequestBody(
  request: Request,
  maxAdminQueryBodyBytes: number,
): Promise<Readonly<{ sql: string; queryId?: string; minimumFunnelStep?: FirstLaunchFunnelStepId }>> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null && contentLengthHeader !== "") {
    const contentLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(contentLength) && contentLength > maxAdminQueryBodyBytes) {
      throw new HttpError(400, "Admin query body is too large.", "ADMIN_QUERY_INVALID_REQUEST");
    }
  }

  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, "utf8") > maxAdminQueryBodyBytes) {
    throw new HttpError(400, "Admin query body is too large.", "ADMIN_QUERY_INVALID_REQUEST");
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody) as unknown;
  } catch {
    throw new HttpError(400, "Admin query body must be valid JSON.", "ADMIN_QUERY_INVALID_REQUEST");
  }

  if (typeof parsedBody !== "object" || parsedBody === null || !("sql" in parsedBody)) {
    throw new HttpError(400, "Admin query body must include sql.", "ADMIN_QUERY_INVALID_REQUEST");
  }

  const { sql } = parsedBody;
  if (typeof sql !== "string") {
    throw new HttpError(400, "Admin query sql must be a string.", "ADMIN_QUERY_INVALID_REQUEST");
  }
  const minimumFunnelStep = "minimumFunnelStep" in parsedBody ? parsedBody.minimumFunnelStep : undefined;
  if (minimumFunnelStep !== undefined && !isFirstLaunchFunnelStepId(minimumFunnelStep)) {
    throw new HttpError(400, "Unsupported minimumFunnelStep for the Main funnel.", "ADMIN_QUERY_INVALID_REQUEST");
  }

  return {
    sql,
    minimumFunnelStep,
    queryId: "queryId" in parsedBody ? expectUuidString(parsedBody.queryId, "queryId") : undefined,
  };
}

export function createAdminRoutes(options: AdminRoutesOptions): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const requireAdminRequestFn = options.requireAdminRequestFn ?? requireAdminRequest;
  const executeAdminQueryFn = options.executeAdminQueryFn ?? executeAdminQuery;
  const maxAdminQueryBodyBytes = options.maxAdminQueryBodyBytes ?? defaultMaxAdminQueryBodyBytes;
  const now = options.now ?? (() => new Date());

  app.get("/admin/session", async (context) => {
    const adminContext = await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    return context.json({
      email: adminContext.email,
      isAdmin: true,
      authTransport: adminContext.transport,
      csrfToken: adminContext.transport === "session" && adminContext.requestAuthInputs.sessionToken !== undefined
        ? await getSessionCsrfToken(adminContext.requestAuthInputs.sessionToken)
        : null,
    });
  });

  app.post("/admin/reports/query", async (context) => {
    const adminContext = await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const { sql, queryId, minimumFunnelStep } = await parseAdminQueryRequestBody(context.req.raw, maxAdminQueryBodyBytes);
    const report = await executeAdminQueryFn({
      sql,
      minimumFunnelStep,
      adminTransport: adminContext.transport,
      queryTag: queryId === undefined ? undefined : adminQueryTag(adminContext.subjectUserId, queryId),
      adminEmail: adminContext.email,
      requestId: context.get("requestId") ?? "unknown",
      executedAt: now(),
    }).catch((error: unknown) => {
      if (error instanceof HttpError && error.code === "ADMIN_QUERY_CANCELLED") return null;
      throw error;
    });

    return report === null ? context.body(null, 204) : context.json(report);
  });

  app.post("/admin/reports/query/cancel", async (context) => {
    const adminContext = await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const { queryIds } = expectRecord(await parseJsonBodyWithByteLimit(
      context.req.raw, 512, "Admin cancellation body is too large.", "ADMIN_QUERY_INVALID_REQUEST",
    ));
    if (!Array.isArray(queryIds) || queryIds.length < 1 || queryIds.length > 4) {
      throw new HttpError(400, "Expected one to four admin query IDs.", "ADMIN_QUERY_INVALID_REQUEST");
    }
    const tags = queryIds.map((id) => adminQueryTag(adminContext.subjectUserId, expectUuidString(id, "queryId")));
    await cancelAdminQueries(tags);
    return context.body(null, 204);
  });

  app.get("/admin/reports/first-launch-snapshot", async (context) => {
    context.header("Cache-Control", "private, no-store");
    await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const snapshot = await loadAdminFirstLaunchSnapshotFromS3(createBackendObservationScope(
      "backend-api",
      context.get("requestId") ?? null,
      context.req.path,
      context.req.method,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ));
    if (snapshot === null) {
      throw new HttpError(404, "Admin First launch snapshot has not been generated yet.", adminFirstLaunchSnapshotNotReadyCode);
    }
    return context.json(snapshot);
  });

  app.use(`${chartAnnotationsPath}/*`, async (context, next) => {
    context.header("Cache-Control", "private, no-store");
    await next();
  });

  app.get(chartAnnotationsPath, async (context) => {
    await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const filters = parseChartAnnotationFilters(context.req.query());
    return context.json(await listChartAnnotations(filters));
  });

  app.post(chartAnnotationsPath, async (context) => {
    const adminContext = await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const input = await readChartAnnotationInput(context.req.raw);
    return context.json(await createChartAnnotation(input, adminContext.email), 201);
  });

  app.put(chartAnnotationPath, async (context) => {
    const adminContext = await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const id = parseChartAnnotationId(context.req.param("annotationId"));
    const input = await readChartAnnotationInput(context.req.raw);
    return context.json(await updateChartAnnotation(id, input, adminContext.email));
  });

  app.post(`${chartAnnotationPath}/delete`, async (context) => {
    await requireAdminRequestFn(context.req.raw, options.allowedOrigins);
    const id = parseChartAnnotationId(context.req.param("annotationId"));
    await deleteChartAnnotation(id);
    return context.body(null, 204);
  });

  return app;
}
