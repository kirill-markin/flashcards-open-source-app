// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import "./endpointsTestSupport";
import { createSessionResponse } from "../ApiTestSupport";
import { getSession } from "../transport/transport";
import { pullReviewHistorySync, pullSyncChanges } from "./sync";

describe("sync API endpoints", () => {
  it("opts incremental sync pulls into media asset registry metadata", async () => {
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createSessionResponse(null))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        changes: [],
        nextHotChangeId: 42,
        hasMore: false,
      }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
        },
      }));
    vi.stubGlobal("fetch", fetchMock);

    const session = await getSession();
    await pullSyncChanges(
      "workspace-1",
      "device-1",
      "web",
      "1.0.0",
      41,
      100,
      true,
      new AbortController().signal,
      session.userId,
    );

    const requestInit = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    const requestBody = JSON.parse(String(requestInit?.body)) as Readonly<{ includeMediaAssets?: unknown }>;
    expect(requestBody.includeMediaAssets).toBe(true);
  });

  it("decodes review-history events with optional reviewed timezone", async () => {
    const reviewEventWithTimeZone = {
      reviewEventId: "review-1",
      workspaceId: "workspace-1",
      cardId: "card-1",
      replicaId: "device-1",
      clientEventId: "client-event-1",
      rating: 2,
      reviewedAtClient: "2026-03-10T10:00:00.000Z",
      reviewedTimeZone: "Europe/Madrid",
      reviewedAtServer: "2026-03-10T10:00:01.000Z",
    } as const;
    const reviewEventWithoutTimeZone = {
      reviewEventId: "review-2",
      workspaceId: "workspace-1",
      cardId: "card-2",
      replicaId: "device-1",
      clientEventId: "client-event-2",
      rating: 3,
      reviewedAtClient: "2026-03-10T11:00:00.000Z",
      reviewedAtServer: "2026-03-10T11:00:01.000Z",
    } as const;
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createSessionResponse({ userId: "user-1" }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        reviewEvents: [
          reviewEventWithTimeZone,
          reviewEventWithoutTimeZone,
        ],
        nextReviewSequenceId: 43,
        hasMore: false,
      }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
        },
      }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await pullReviewHistorySync(
      "workspace-1",
      "user-1",
      "device-1",
      "web",
      "1.0.0",
      41,
      0,
      100,
      new AbortController().signal,
    );

    expect(result).toEqual({
      reviewEvents: [
        reviewEventWithTimeZone,
        reviewEventWithoutTimeZone,
      ],
      nextReviewSequenceId: 43,
      hasMore: false,
    });
    expect(result.reviewEvents[1]).not.toHaveProperty("reviewedTimeZone");
  });
});
