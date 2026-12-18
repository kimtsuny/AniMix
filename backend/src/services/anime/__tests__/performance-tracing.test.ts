import { describe, it } from "node:test";
import assert from "node:assert/strict";
import prisma from "../../../config/prisma.js";
import { getSeasonEpisodes } from "../../../controllers/anime.controller.js";
import { resolveAnonymousSeasonEpisodes } from "../anonymous-anime.service.js";
import {
  discoverCandidatesForSeason,
  planSeasonFromCandidates,
  type LogicalSeasonDefinition,
} from "../mapping/phase3-planner.js";
import { discoverCandidatesForAnime } from "../mapping/candidate-discovery.js";
import { aniKotoProvider } from "../../streaming/providers/anikoto.provider.js";
import { animeParadiseProvider } from "../../streaming/providers/animeparadise.provider.js";
import * as anilistService from "../../anilist/anilist.service.js";
import {
  finishTrace,
  getTraceContext,
  traceEvent,
  traceIncrement,
  traceStep,
  traceStepSync,
  withTrace,
  type PerformanceTraceReport,
} from "../../../utils/performance-tracer.js";

function createMockReqRes(
  params: Record<string, any> = {},
  query: Record<string, any> = {},
  user: any = null
) {
  let statusCode = 200;
  let responseData: any = null;

  const req: any = {
    params,
    query,
    user,
  };

  const res: any = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(data: any) {
      responseData = data;
      return this;
    },
  };

  return {
    req,
    res,
    getStatus: () => statusCode,
    getData: () => responseData,
  };
}

function captureTraceReports(): {
  reports: PerformanceTraceReport[];
  restore: () => void;
} {
  const reports: PerformanceTraceReport[] = [];
  const originalLog = console.log;

  console.log = (...args: any[]) => {
    if (args.length === 1 && typeof args[0] === "string") {
      try {
        const parsed = JSON.parse(args[0]);
        if (parsed && parsed.type === "performance_trace") {
          reports.push(parsed as PerformanceTraceReport);
          return;
        }
      } catch {
        // non-JSON log line
      }
    }
    originalLog.apply(console, args);
  };

  return {
    reports,
    restore: () => {
      console.log = originalLog;
    },
  };
}

function buildAniListAnimeMock(id: number, title: string, episodes = 12) {
  return {
    id,
    title: {
      english: title,
      romaji: title,
      native: title,
    },
    description: `Mock description for ${title}`,
    coverImage: {
      extraLarge: `https://cdn.example.com/${id}-xl.jpg`,
      large: `https://cdn.example.com/${id}-lg.jpg`,
    },
    bannerImage: `https://cdn.example.com/${id}-banner.jpg`,
    streamingEpisodes: [
      {
        title: "Episode 1 - Pilot",
        thumbnail: `https://cdn.example.com/${id}-ep1.jpg`,
      },
    ],
    episodes,
    duration: 24,
    format: "TV",
    status: "FINISHED",
    season: "SPRING",
    seasonYear: 2024,
    startDate: { year: 2024, month: 4, day: 1 },
    synonyms: [],
    genres: ["Action"],
    relations: { edges: [] },
  };
}

function buildAniKotoSearchHtml(
  items: Array<{ id: string; title: string; epCount: number; href?: string }>
): string {
  const blocks = items
    .map(
      (item) => `
      <div class="item">
        <div class="poster" data-tip="${item.id}">
          <img src="https://cdn.example.com/${item.id}.jpg" />
        </div>
        <a class="name" href="${item.href ?? `/watch/${item.id}`}" data-jp="${item.title}">${item.title}</a>
        <div class="ep-status total">${item.epCount}</div>
        <div class="right">TV</div>
      </div>`
    )
    .join("\n");

  return `<html><body><div class="main">${blocks}</div></body></html>`;
}

describe("Performance Tracing Utility & End-to-End Guest Instrumentation", () => {
  it("1. Each request receives a unique trace ID", async () => {
    const reports: PerformanceTraceReport[] = [];

    await withTrace(
      { animeId: 101, seasonNumber: 1, mode: "guest" },
      async () => {
        const ctx = getTraceContext();
        assert.ok(ctx?.traceId);
        await traceStep("sample-step", async () => "ok");
      },
      { onReport: (r) => reports.push(r) }
    );

    await withTrace(
      { animeId: 102, seasonNumber: 1, mode: "guest" },
      async () => {
        const ctx = getTraceContext();
        assert.ok(ctx?.traceId);
        await traceStep("sample-step", async () => "ok");
      },
      { onReport: (r) => reports.push(r) }
    );

    assert.strictEqual(reports.length, 2);
    assert.ok(reports[0].traceId.length > 0);
    assert.ok(reports[1].traceId.length > 0);
    assert.notStrictEqual(reports[0].traceId, reports[1].traceId);
  });

  it("2. Concurrent requests do not contaminate each other's spans, counters, or events", async () => {
    const reports: PerformanceTraceReport[] = [];

    const runRequest = (
      animeId: number,
      delayMs: number,
      counterTarget: number,
      spanName: string
    ) =>
      withTrace(
        { animeId, seasonNumber: 1, mode: "guest" },
        async () => {
          traceEvent("started", { animeId });
          for (let i = 0; i < counterTarget; i++) {
            traceIncrement("customWorkUnits");
          }
          await traceStep(spanName, async (span) => {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            span.addMetadata({ animeId });
          });
          traceEvent("completed", { animeId });
        },
        { onReport: (r) => reports.push(r) }
      );

    await Promise.all([
      runRequest(1001, 25, 2, "slow-request-span"),
      runRequest(1002, 5, 5, "fast-request-span"),
      runRequest(1003, 15, 3, "medium-request-span"),
    ]);

    assert.strictEqual(reports.length, 3);
    const traceIds = new Set(reports.map((r) => r.traceId));
    assert.strictEqual(traceIds.size, 3);

    const r1 = reports.find((r) => r.request.animeId === 1001)!;
    const r2 = reports.find((r) => r.request.animeId === 1002)!;
    const r3 = reports.find((r) => r.request.animeId === 1003)!;

    assert.deepStrictEqual(
      r1.spans.map((s) => s.name),
      ["slow-request-span"]
    );
    assert.deepStrictEqual(
      r2.spans.map((s) => s.name),
      ["fast-request-span"]
    );
    assert.deepStrictEqual(
      r3.spans.map((s) => s.name),
      ["medium-request-span"]
    );

    assert.strictEqual(r1.counters.customWorkUnits, 2);
    assert.strictEqual(r2.counters.customWorkUnits, 5);
    assert.strictEqual(r3.counters.customWorkUnits, 3);

    assert.ok(r1.events.every((e) => e.metadata?.animeId === 1001));
    assert.ok(r2.events.every((e) => e.metadata?.animeId === 1002));
    assert.ok(r3.events.every((e) => e.metadata?.animeId === 1003));
  });

  it("3. Nested and parallel async operations retain the correct AsyncLocalStorage parentSpanId", async () => {
    let report: PerformanceTraceReport | null = null;

    await withTrace(
      { animeId: 2001, seasonNumber: 1, mode: "guest" },
      async () => {
        await traceStep("outer", async () => {
          await Promise.all([
            traceStep("branch-a", async () => {
              await new Promise((r) => setTimeout(r, 10));
              await traceStep("branch-a-child", async () => {
                traceEvent("inside-a-child");
              });
            }),
            traceStep("branch-b", async () => {
              await new Promise((r) => setTimeout(r, 5));
              traceStepSync("branch-b-sync-child", () => 42);
            }),
          ]);
        });
      },
      { onReport: (r) => (report = r) }
    );

    assert.ok(report);
    const finalReport = report as PerformanceTraceReport;
    const byName = new Map(finalReport.spans.map((s) => [s.name, s]));

    const outer = byName.get("outer")!;
    const branchA = byName.get("branch-a")!;
    const branchAChild = byName.get("branch-a-child")!;
    const branchB = byName.get("branch-b")!;
    const branchBChild = byName.get("branch-b-sync-child")!;

    assert.strictEqual(outer.parentSpanId, null);
    assert.strictEqual(branchA.parentSpanId, outer.id);
    assert.strictEqual(branchB.parentSpanId, outer.id);
    assert.strictEqual(branchAChild.parentSpanId, branchA.id);
    assert.strictEqual(branchBChild.parentSpanId, branchB.id);

    const evt = finalReport.events.find((e) => e.name === "inside-a-child");
    assert.ok(evt);
    assert.strictEqual(evt.spanId, branchAChild.id);
  });

  it("4. Failed spans record their duration and failure status", async () => {
    let report: PerformanceTraceReport | null = null;

    await withTrace(
      { animeId: 3001, seasonNumber: 1, mode: "guest" },
      async () => {
        await assert.rejects(
          traceStep("failing-step", async () => {
            await new Promise((r) => setTimeout(r, 8));
            throw new Error("Simulated upstream failure");
          }),
          /Simulated upstream failure/
        );
      },
      { onReport: (r) => (report = r) }
    );

    assert.ok(report);
    const finalReport = report as PerformanceTraceReport;
    assert.strictEqual(finalReport.spans.length, 1);
    const span = finalReport.spans[0];
    assert.strictEqual(span.name, "failing-step");
    assert.strictEqual(span.status, "error");
    assert.strictEqual(span.error, "Simulated upstream failure");
    assert.ok(span.durationMs >= 0);
  });

  it("5. Failed and early-exit guest requests still produce a single structured JSON report", async () => {
    const capture = captureTraceReports();
    const originalFetch = globalThis.fetch;
    anilistService.clearAniListCache();

    // Case A: Controller throws / upstream AniList 500 error
    globalThis.fetch = (async () => ({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      headers: new Headers(),
    })) as any;

    try {
      const { req: reqErr, res: resErr, getStatus: getErrStatus } = createMockReqRes(
        { animeId: "95001", seasonNumber: "1" },
        {},
        null
      );
      await getSeasonEpisodes(reqErr, resErr);
      assert.strictEqual(getErrStatus(), 500);

      // Case B: Validation early exit (400)
      const { req: reqBad, res: resBad, getStatus: getBadStatus } = createMockReqRes(
        { animeId: "not-a-number", seasonNumber: "1" },
        {},
        null
      );
      await getSeasonEpisodes(reqBad, resBad);
      assert.strictEqual(getBadStatus(), 400);

      // Case C: withTrace direct rejection also produces an error report
      const directReports: PerformanceTraceReport[] = [];
      await assert.rejects(
        withTrace(
          { animeId: 95002, seasonNumber: 1, mode: "guest" },
          async () => {
            throw new Error("Boom");
          },
          { onReport: (r) => directReports.push(r) }
        ),
        /Boom/
      );
      assert.strictEqual(directReports.length, 1);
      assert.strictEqual(directReports[0].status, "error");

      assert.strictEqual(capture.reports.length, 2);
      assert.strictEqual(capture.reports[0].status, "error");
      assert.strictEqual(capture.reports[0].request.httpStatus, 500);
      assert.strictEqual(capture.reports[0].request.mode, "guest");
      assert.ok(
        capture.reports[0].spans.some(
          (s) => s.name === "anilist-http-request" && s.metadata?.httpStatus === 500
        )
      );

      assert.strictEqual(capture.reports[1].status, "error");
      assert.strictEqual(capture.reports[1].request.httpStatus, 400);
      assert.ok(
        capture.reports[1].events.some((e) => e.name === "validation-failed")
      );
    } finally {
      globalThis.fetch = originalFetch;
      capture.restore();
      anilistService.clearAniListCache();
    }
  });

  it("6. Requests without tracing (and authenticated requests) continue to work normally without emitting trace reports", async () => {
    const capture = captureTraceReports();
    const originalFetch = globalThis.fetch;
    const originalGetEpisodes = aniKotoProvider.getEpisodes;
    anilistService.clearAniListCache();

    globalThis.fetch = (async (url: any) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("anilist.co")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "X-RateLimit-Remaining": "89" }),
          json: async () => ({
            data: {
              Media: buildAniListAnimeMock(96001, "Untraced Test Anime", 2),
            },
          }),
        } as any;
      }
      if (urlStr.includes("anikototv.to/filter")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            buildAniKotoSearchHtml([
              { id: "koto-96001", title: "Untraced Test Anime", epCount: 2 },
            ]),
        } as any;
      }
      throw new Error(`Unexpected fetch URL in test: ${urlStr}`);
    }) as any;

    aniKotoProvider.getEpisodes = async () => [
      { id: "anikoto:ep1", number: 1, title: "Episode 1" },
      { id: "anikoto:ep2", number: 2, title: "Episode 2" },
    ];

    try {
      assert.strictEqual(getTraceContext(), undefined);
      assert.strictEqual(finishTrace(), null);

      const res = await resolveAnonymousSeasonEpisodes(96001, 1);
      assert.ok(res);
      assert.strictEqual(res.season.episodes.length, 2);

      // Also verify authenticated controller path does not emit a guest performance_trace
      const originalAnimeFind = prisma.anime.findUnique;
      const originalSeasonFind = prisma.animeSeason.findUnique;
      const originalEpisodeFind = prisma.episode.findMany;
      const originalSeasonMany = prisma.animeSeason.findMany;

      prisma.anime.findUnique = (async () => ({
        id: 55,
        anilistId: 96001,
        title: "Untraced Test Anime",
        description: null,
        coverImage: null,
        bannerImage: null,
      })) as any;
      prisma.animeSeason.findUnique = (async () => ({
        id: 66,
        animeId: 55,
        number: 1,
        title: "Season 1",
        anilistId: 96001,
        provider: "anikoto",
        providerId: "koto-96001",
      })) as any;
      prisma.episode.findMany = (async () => [
        { id: 77, number: 1, title: "Episode 1", thumbnail: null },
      ]) as any;
      prisma.animeSeason.findMany = (async () => [
        { id: 66, number: 1, title: "Season 1", anilistId: 96001, _count: { episodes: 1 } },
      ]) as any;

      try {
        const { req, res: mockRes, getStatus } = createMockReqRes(
          { animeId: "96001", seasonNumber: "1" },
          {},
          { id: 1, email: "user@example.com" }
        );
        await getSeasonEpisodes(req, mockRes);
        assert.strictEqual(getStatus(), 200);
      } finally {
        prisma.anime.findUnique = originalAnimeFind;
        prisma.animeSeason.findUnique = originalSeasonFind;
        prisma.episode.findMany = originalEpisodeFind;
        prisma.animeSeason.findMany = originalSeasonMany;
      }

      assert.strictEqual(capture.reports.length, 0);
    } finally {
      globalThis.fetch = originalFetch;
      aniKotoProvider.getEpisodes = originalGetEpisodes;
      capture.restore();
      anilistService.clearAniListCache();
    }
  });

  it("7 & 8. End-to-end guest episode resolution traces full pipeline, emits one JSON report, and bypasses PostgreSQL", async () => {
    const capture = captureTraceReports();
    const originalFetch = globalThis.fetch;
    const originalGetEpisodes = aniKotoProvider.getEpisodes;
    anilistService.clearAniListCache();

    let dbReadCount = 0;
    let dbWriteCount = 0;
    const originalAnimeFind = prisma.anime.findUnique;
    const originalAnimeUpsert = prisma.anime.upsert;
    const originalSeasonFind = prisma.animeSeason.findUnique;
    const originalSeasonFirst = prisma.animeSeason.findFirst;
    const originalEpisodeFind = prisma.episode.findMany;

    prisma.anime.findUnique = (async () => {
      dbReadCount++;
      return null;
    }) as any;
    prisma.anime.upsert = (async () => {
      dbWriteCount++;
      return {} as any;
    }) as any;
    prisma.animeSeason.findUnique = (async () => {
      dbReadCount++;
      return null;
    }) as any;
    prisma.animeSeason.findFirst = (async () => {
      dbReadCount++;
      return null;
    }) as any;
    prisma.episode.findMany = (async () => {
      dbReadCount++;
      return [];
    }) as any;

    globalThis.fetch = (async (url: any) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("anilist.co")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            "X-RateLimit-Limit": "90",
            "X-RateLimit-Remaining": "88",
            "X-RateLimit-Reset": "1700000000",
          }),
          json: async () => ({
            data: {
              Media: buildAniListAnimeMock(97001, "Mock Hero Saga", 3),
            },
          }),
        } as any;
      }
      if (urlStr.includes("anikototv.to/filter")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            buildAniKotoSearchHtml([
              { id: "koto-97001", title: "Mock Hero Saga", epCount: 3 },
            ]),
        } as any;
      }
      if (urlStr.includes("anikototv.to/watch/")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            `<div class="bmeta">Premiered: SPRING 2024</div>`,
        } as any;
      }
      throw new Error(`Unexpected fetch URL in test: ${urlStr}`);
    }) as any;

    aniKotoProvider.getEpisodes = async (mediaId: string) => [
      { id: `${mediaId}-1`, number: 1, title: "Episode 1" },
      { id: `${mediaId}-2`, number: 2, title: "Episode 2" },
      { id: `${mediaId}-3`, number: 3, title: "Episode 3" },
    ];

    try {
      // First request: cold cache (live upstream calls)
      const { req, res, getStatus, getData } = createMockReqRes(
        { animeId: "97001", seasonNumber: "1" },
        { offset: "0", limit: "2" },
        null
      );
      await getSeasonEpisodes(req, res);

      assert.strictEqual(getStatus(), 200);
      assert.strictEqual(getData().season.episodes.length, 2);
      assert.strictEqual(getData().pagination.total, 3);
      assert.strictEqual(getData().pagination.hasMore, true);
      assert.strictEqual(dbReadCount, 0, "Guest mode must perform 0 DB reads");
      assert.strictEqual(dbWriteCount, 0, "Guest mode must perform 0 DB writes");

      assert.strictEqual(capture.reports.length, 1);
      const coldReport = capture.reports[0];

      assert.strictEqual(coldReport.type, "performance_trace");
      assert.strictEqual(coldReport.status, "success");
      assert.strictEqual(coldReport.request.animeId, 97001);
      assert.strictEqual(coldReport.request.seasonNumber, 1);
      assert.strictEqual(coldReport.request.offset, 0);
      assert.strictEqual(coldReport.request.limit, 2);
      assert.strictEqual(coldReport.request.mode, "guest");
      assert.strictEqual(coldReport.request.httpStatus, 200);
      assert.ok(coldReport.totalDurationMs >= 0);

      const spanNames = new Set(coldReport.spans.map((s) => s.name));
      for (const expectedSpan of [
        "resolve-anonymous-season-episodes",
        "anonymous-result-cache-lookup",
        "series-structure-cache-lookup",
        "series-structure-resolution",
        "anilist-http-request",
        "candidate-discovery",
        "discover-candidates-for-season",
        "discover-candidates-for-anime",
        "anikoto-search-query",
        "anikoto-search-page-1",
        "anikoto-year-extraction",
        "season-planning",
        "plan-season-from-candidates",
        "provider-episode-fetch",
        "thumbnail-resolution",
        "episode-list-construction",
      ]) {
        assert.ok(
          spanNames.has(expectedSpan),
          `Expected span "${expectedSpan}" to be recorded`
        );
      }

      assert.strictEqual(coldReport.counters.aniListRequests, 1);
      assert.strictEqual(coldReport.counters.anikotoSearchRequests, 1);
      assert.strictEqual(coldReport.counters.candidatesFound, 1);
      assert.strictEqual(coldReport.counters.providerEpisodeFetches, 1);
      assert.strictEqual(coldReport.counters.finalEpisodes, 3);
      assert.strictEqual(coldReport.counters.anonymousResultCacheMisses, 1);

      // Second request: warm anonymousResultCache hit (0 provider/network work)
      const { req: req2, res: res2, getStatus: getStatus2 } = createMockReqRes(
        { animeId: "97001", seasonNumber: "1" },
        {},
        null
      );
      await getSeasonEpisodes(req2, res2);
      assert.strictEqual(getStatus2(), 200);
      assert.strictEqual(capture.reports.length, 2);

      const warmReport = capture.reports[1];
      assert.notStrictEqual(warmReport.traceId, coldReport.traceId);
      assert.strictEqual(warmReport.counters.anonymousResultCacheHits, 1);
      assert.strictEqual(warmReport.counters.aniListRequests, 0);
      assert.strictEqual(warmReport.counters.anikotoSearchRequests, 0);
      assert.strictEqual(warmReport.counters.providerEpisodeFetches, 0);
      assert.strictEqual(warmReport.counters.finalEpisodes, 3);
      assert.strictEqual(dbReadCount, 0);
      assert.strictEqual(dbWriteCount, 0);
    } finally {
      globalThis.fetch = originalFetch;
      aniKotoProvider.getEpisodes = originalGetEpisodes;
      prisma.anime.findUnique = originalAnimeFind;
      prisma.anime.upsert = originalAnimeUpsert;
      prisma.animeSeason.findUnique = originalSeasonFind;
      prisma.animeSeason.findFirst = originalSeasonFirst;
      prisma.episode.findMany = originalEpisodeFind;
      capture.restore();
      anilistService.clearAniListCache();
    }
  });

  it("9. Instruments AnimeParadise emergency fallback, retries, and AniKoto provider catalog/fallbacks", async () => {
    const capture = captureTraceReports();
    const originalFetch = globalThis.fetch;
    const originalApGetEpisodes = animeParadiseProvider.getEpisodes;
    anilistService.clearAniListCache();

    globalThis.fetch = (async (url: any) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("anilist.co")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            data: {
              Media: buildAniListAnimeMock(98001, "Fallback Quest", 2),
            },
          }),
        } as any;
      }
      if (urlStr.includes("anikototv.to/filter")) {
        // AniKoto yields 0 search results -> triggers AnimeParadise fallback
        return {
          ok: true,
          status: 200,
          text: async () => buildAniKotoSearchHtml([]),
        } as any;
      }
      if (urlStr.includes("api.animeparadise.moe/search")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              {
                _id: "ap-98001",
                title: "Fallback Quest",
                episodeCount: 2,
                year: 2024,
              },
            ],
          }),
        } as any;
      }
      throw new Error(`Unexpected fetch URL in test: ${urlStr}`);
    }) as any;

    animeParadiseProvider.getEpisodes = async () => [
      { id: "ep1:ap-98001", number: 1, title: "Episode 1" },
      { id: "ep2:ap-98001", number: 2, title: "Episode 2" },
    ];

    try {
      const { req, res, getStatus } = createMockReqRes(
        { animeId: "98001", seasonNumber: "1" },
        {},
        null
      );
      await getSeasonEpisodes(req, res);
      assert.strictEqual(getStatus(), 200);
      assert.strictEqual(capture.reports.length, 1);

      const report = capture.reports[0];
      assert.strictEqual(report.counters.animeParadiseFallbacks, 1);
      assert.strictEqual(report.counters.animeParadiseSearchRequests, 1);
      assert.strictEqual(report.counters.providerEpisodeFetches, 1);
      assert.ok(
        report.events.some(
          (e) =>
            e.name === "animeparadise-fallback-triggered" &&
            e.metadata?.reason === "no_anikoto_candidates"
        )
      );
      assert.ok(report.spans.some((s) => s.name === "animeparadise-fallback"));
      assert.ok(report.spans.some((s) => s.name === "animeparadise-search-query"));

      // Also verify anikotoProvider.getEpisodes instrumentation directly (AniList fallback path)
      let providerReport: PerformanceTraceReport | null = null;
      await withTrace(
        { mode: "unit-test" },
        async () => {
          const eps = await aniKotoProvider.getEpisodes("anilist:98001");
          assert.strictEqual(eps.length, 2);
        },
        { onReport: (r) => (providerReport = r) }
      );
      assert.ok(providerReport);
      const finalProviderReport = providerReport as PerformanceTraceReport;
      assert.strictEqual(finalProviderReport.counters.anikotoAnilistFallbacks, 1);
      assert.ok(
        finalProviderReport.spans.some((s) => s.name === "anikoto-get-episodes")
      );
      assert.ok(
        finalProviderReport.spans.some(
          (s) => s.name === "anikoto-anilist-fallback-lookup"
        )
      );
    } finally {
      globalThis.fetch = originalFetch;
      animeParadiseProvider.getEpisodes = originalApGetEpisodes;
      capture.restore();
      anilistService.clearAniListCache();
    }
  });

  it("10. Concurrent guest requests coalesce in-flight without contaminating each other's traces", async () => {
    const capture = captureTraceReports();
    const originalFetch = globalThis.fetch;
    const originalGetEpisodes = aniKotoProvider.getEpisodes;
    anilistService.clearAniListCache();

    globalThis.fetch = (async (url: any) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      if (urlStr.includes("anilist.co")) {
        await new Promise((r) => setTimeout(r, 20));
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            data: {
              Media: buildAniListAnimeMock(99001, "Coalesced Saga", 2),
            },
          }),
        } as any;
      }
      if (urlStr.includes("anikototv.to/filter")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            buildAniKotoSearchHtml([
              { id: "koto-99001", title: "Coalesced Saga", epCount: 2 },
            ]),
        } as any;
      }
      throw new Error(`Unexpected fetch URL in test: ${urlStr}`);
    }) as any;

    aniKotoProvider.getEpisodes = async () => [
      { id: "koto-99001-1", number: 1, title: "Episode 1" },
      { id: "koto-99001-2", number: 2, title: "Episode 2" },
    ];

    try {
      const r1 = createMockReqRes({ animeId: "99001", seasonNumber: "1" }, {}, null);
      const r2 = createMockReqRes({ animeId: "99001", seasonNumber: "1" }, {}, null);

      await Promise.all([
        getSeasonEpisodes(r1.req, r1.res),
        getSeasonEpisodes(r2.req, r2.res),
      ]);

      assert.strictEqual(r1.getStatus(), 200);
      assert.strictEqual(r2.getStatus(), 200);
      assert.strictEqual(capture.reports.length, 2);

      const [repA, repB] = capture.reports;
      assert.notStrictEqual(repA.traceId, repB.traceId);

      const leader = repA.counters.inFlightResolutionMisses === 1 ? repA : repB;
      const follower = repA.counters.inFlightResolutionHits === 1 ? repA : repB;

      assert.strictEqual(leader.counters.inFlightResolutionMisses, 1);
      assert.strictEqual(leader.counters.aniListRequests, 1);
      assert.strictEqual(follower.counters.inFlightResolutionHits, 1);
      assert.strictEqual(follower.counters.aniListRequests, 0);
      assert.ok(
        follower.spans.some((s) => s.name === "in-flight-resolution-wait")
      );
    } finally {
      globalThis.fetch = originalFetch;
      aniKotoProvider.getEpisodes = originalGetEpisodes;
      capture.restore();
      anilistService.clearAniListCache();
    }
  });
});
