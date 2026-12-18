
import {
  traceEvent,
  traceIncrement,
  traceStep,
} from "../../utils/performance-tracer.js";

const ANILIST_API_URL = "https://graphql.anilist.co";

/* =========================================
   AniList Request Monitoring
========================================= */

interface AniListMonitorMetadata {
  operationName: string;
  requestType: "single" | "batch";
  requestedIds: number[];
}

interface AniListRateLimit {
  limit: string | null;
  remaining: string | null;
  reset: string | null;
  retryAfter: string | null;
}

function getRateLimitHeaders(headers?: Headers | null): AniListRateLimit {
  return {
    limit: headers?.get?.("X-RateLimit-Limit") ?? null,
    remaining: headers?.get?.("X-RateLimit-Remaining") ?? null,
    reset: headers?.get?.("X-RateLimit-Reset") ?? null,
    retryAfter: headers?.get?.("Retry-After") ?? null,
  };
}

function isTimeoutError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof Error) {
    return (
      error.name === "AbortError" ||
      error.name === "TimeoutError" ||
      /timeout|timed out|aborted/i.test(error.message)
    );
  }
  return /timeout|timed out|aborted/i.test(String(error));
}

async function monitoredAniListFetch(
  body: string,
  metadata: AniListMonitorMetadata
): Promise<Response> {
  const startTime = performance.now();
  const requestId = crypto.randomUUID();

  const logMetadata = {
    requestId,
    ...metadata,
    batchSize: metadata.requestedIds.length,
    timestamp: new Date().toISOString(),
  };

  console.info("[AniList] Request Started", logMetadata);

  try {
    const response = await traceStep(
      "anilist-http-request",
      async (span) => {
        traceIncrement("aniListRequests");
        try {
          const res = await fetch(ANILIST_API_URL, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body,
          });
          const rateLimit = getRateLimitHeaders(res.headers);
          span.addMetadata({
            httpStatus: res.status,
            ok: res.ok,
            rateLimited: res.status === 429,
            rateLimit,
          });
          if (!res.ok) {
            traceIncrement("aniListErrors");
            if (res.status === 429) {
              traceIncrement("aniListRateLimits");
            }
          }
          return res;
        } catch (err) {
          const isTimeout = isTimeoutError(err);
          traceIncrement("aniListErrors");
          if (isTimeout) traceIncrement("aniListTimeouts");
          span.addMetadata({
            isTimeout,
          });
          throw err;
        }
      },
      {
        operationName: metadata.operationName,
        requestType: metadata.requestType,
        batchSize: metadata.requestedIds.length,
        retryCount: 0,
      }
    );

    const durationMs = Math.round(
      performance.now() - startTime
    );

    const rateLimit = getRateLimitHeaders(response.headers);

    const logData = {
      ...logMetadata,
      status: response.status,
      statusText: response.statusText,
      durationMs,
      rateLimit,
    };

    if (response.status === 429) {
      console.error("[AniList] RATE LIMITED", logData);
    } else if (!response.ok) {
      console.error("[AniList] HTTP ERROR", logData);
    } else {
      console.info("[AniList] Request Completed", logData);
    }

    return response;
  } catch (error) {
    const durationMs = Math.round(
      performance.now() - startTime
    );

    console.error("[AniList] Network Error", {
      ...logMetadata,
      durationMs,
      error:
        error instanceof Error
          ? error.message
          : String(error),
    });

    throw error;
  }
}

/* =========================================
   GraphQL Queries
========================================= */

const ANIME_BY_ID_QUERY = `
  query AnimeById($id: Int!) {
    Media(id: $id, type: ANIME) {
      id

      title {
        english
        romaji
        native
      }

      description

      coverImage {
        extraLarge
        large
      }

      bannerImage

      streamingEpisodes {
        title
        thumbnail
      }

      episodes
      duration
      format
      status
      season
      seasonYear
      startDate {
        year
        month
        day
      }
      synonyms
      genres

      relations {
        edges {
          relationType
          node {
            id
            type
            format
            status
            seasonYear
            startDate {
              year
            }
            title {
              english
              romaji
              native
            }
          }
        }
      }
    }
  }
`;

const ANIME_BASIC_BY_ID_QUERY = `
  query AnimeBasicById($id: Int!) {
    Media(id: $id, type: ANIME) {
      id

      title {
        english
        romaji
        native
      }

      description

      coverImage {
        extraLarge
        large
      }

      bannerImage

      episodes
      duration
      format
      status
      season
      seasonYear
      startDate {
        year
        month
        day
      }
      synonyms
      genres

      relations {
        edges {
          relationType
          node {
            id
            type
            format
            status
            seasonYear
            startDate {
              year
            }
            title {
              english
              romaji
              native
            }
          }
        }
      }
    }
  }
`;

const ANIME_BASIC_BATCH_QUERY = `
  query AnimeBasicBatch($ids: [Int]) {
    Page(page: 1, perPage: 50) {
      media(id_in: $ids, type: ANIME) {
        id
        type
        format
        status
        season
        seasonYear
        episodes
        duration
        startDate {
          year
          month
          day
        }
        title {
          english
          romaji
          native
        }
        coverImage {
          extraLarge
          large
        }
        bannerImage
        synonyms
        genres
        relations {
          edges {
            relationType
            node {
              id
              type
              format
              status
              seasonYear
              startDate {
                year
              }
              title {
                english
                romaji
                native
              }
            }
          }
        }
      }
    }
  }
`;

/* =========================================
   Types
========================================= */

export interface AniListRelationNode {
  id: number;
  type: string;
  format: string | null;
  status?: string | null;
  seasonYear?: number | null;
  startDate?: {
    year: number | null;
  } | null;
  title: {
    english: string | null;
    romaji: string | null;
    native: string | null;
  };
}

export interface AniListRelation {
  relationType: string;
  node: AniListRelationNode;
}

export interface AniListAnime {
  id: number;

  title: {
    english: string | null;
    romaji: string | null;
    native: string | null;
  };

  description: string | null;

  coverImage: {
    extraLarge: string | null;
    large: string | null;
  };

  bannerImage: string | null;

  streamingEpisodes?: Array<{
    title: string | null;
    thumbnail: string | null;
  }> | null;

  episodes: number | null;
  duration: number | null;
  format: string | null;
  status: string | null;
  season: string | null;
  seasonYear: number | null;

  startDate?: {
    year: number | null;
    month: number | null;
    day: number | null;
  } | null;

  synonyms?: string[];
  genres: string[];

  relations: {
    edges: AniListRelation[];
  };
}

/* =========================================
   In-Memory Cache
========================================= */

// In-memory cache for AniList responses (5-minute TTL)

interface CachedEntry<T> {
  data: T;
  timestamp: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000;

const animeCache = new Map<number, CachedEntry<AniListAnime>>();
const animeBasicCache = new Map<number, CachedEntry<AniListAnime>>();

/* =========================================
   In-Flight Request Deduplication
========================================= */

const inFlightRequests = new Map<number, Promise<AniListAnime>>();
const inFlightBasicRequests = new Map<number, Promise<AniListAnime>>();

export function clearAniListCache(): void {
  animeCache.clear();
  animeBasicCache.clear();
  inFlightRequests.clear();
  inFlightBasicRequests.clear();
}

/* =========================================
   Deferred Promise
========================================= */

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: any) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: any) => void;

  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

/* =========================================
   Single Anime Request
========================================= */

async function fetchFromAniList(
  query: string,
  variables: { id: number }
): Promise<AniListAnime> {
  const response = await monitoredAniListFetch(
    JSON.stringify({
      query,
      variables,
    }),
    {
      operationName: "AnimeById",
      requestType: "single",
      requestedIds: [variables.id],
    }
  );

  if (!response.ok) {
    throw new Error(
      `AniList request failed: ${response.status} ${response.statusText}`
    );
  }

  const result = await response.json();

  if (result.errors?.length) {
    console.error("[AniList] GraphQL Error", {
      operationName: "AnimeById",
      animeId: variables.id,
      errors: result.errors.map(
        (error: { message?: string }) => error.message
      ),
    });

    throw new Error(
      result.errors[0]?.message ?? "AniList returned an error"
    );
  }

  if (!result.data?.Media) {
    throw new Error(
      `Anime with AniList ID ${variables.id} was not found`
    );
  }

  return result.data.Media;
}

/* =========================================
   Batch Anime Request
========================================= */

async function fetchFromAniListBatch(
  query: string,
  variables: { ids: number[] }
): Promise<AniListAnime[]> {
  const response = await monitoredAniListFetch(
    JSON.stringify({
      query,
      variables,
    }),
    {
      operationName: "AnimeBasicBatch",
      requestType: "batch",
      requestedIds: variables.ids,
    }
  );

  if (!response.ok) {
    throw new Error(
      `AniList request failed: ${response.status} ${response.statusText}`
    );
  }

  const result = await response.json();

  if (result.errors?.length) {
    console.error("[AniList] Batch GraphQL Error", {
      operationName: "AnimeBasicBatch",
      requestedIds: variables.ids,
      errors: result.errors.map(
        (error: { message?: string }) => error.message
      ),
    });

    throw new Error(
      result.errors[0]?.message ?? "AniList returned an error"
    );
  }

  if (result.data?.Page?.media) {
    return result.data.Page.media;
  }

  if (result.data?.Media) {
    return [result.data.Media];
  }

  return [];
}

/* =========================================
   Get Multiple Anime Basic Metadata
========================================= */

/**
 * Fetches basic metadata for multiple anime IDs in a single batch GraphQL request.
 * Integrates with cache, deduplicates input IDs, and coordinates with in-flight requests.
 */

export async function getAnimeBasicByIds(
  ids: number[]
): Promise<AniListAnime[]> {
  if (!ids || ids.length === 0) return [];

  // Deduplicate requested IDs preserving input order

  const uniqueIds: number[] = [];
  const seen = new Set<number>();

  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }

  const now = Date.now();

  const resultsMap = new Map<number, AniListAnime>();
  const uncachedIds: number[] = [];

  for (const id of uniqueIds) {
    const cached = animeBasicCache.get(id) ?? animeCache.get(id);

    if (cached && now - cached.timestamp < CACHE_TTL_MS) {
      resultsMap.set(id, cached.data);
    } else {
      uncachedIds.push(id);
    }
  }

  const cacheHitCount = uniqueIds.length - uncachedIds.length;
  if (cacheHitCount > 0) {
    traceIncrement("aniListCacheHits", cacheHitCount);
  }

  if (uncachedIds.length === 0) {
    traceEvent("anilist-batch-lookup", {
      operationName: "AnimeBasicBatch",
      requestedCount: uniqueIds.length,
      cacheHits: cacheHitCount,
      inFlightHits: 0,
      fetchCount: 0,
    });
    return uniqueIds
      .map((id) => resultsMap.get(id)!)
      .filter(Boolean);
  }

  const inFlightPromises: Array<{
    id: number;
    promise: Promise<AniListAnime>;
  }> = [];

  const idsToFetch: number[] = [];

  const deferredMap = new Map<number, Deferred<AniListAnime>>();

  for (const id of uncachedIds) {
    const inFlight =
      inFlightBasicRequests.get(id) ??
      inFlightRequests.get(id);

    if (inFlight) {
      inFlightPromises.push({
        id,
        promise: inFlight,
      });
    } else {
      idsToFetch.push(id);

      const deferred = createDeferred<AniListAnime>();

      // Prevent unhandled rejection if an error occurs while in-flight
      deferred.promise.catch(() => {});

      deferredMap.set(id, deferred);
      inFlightBasicRequests.set(id, deferred.promise);
    }
  }

  let batchFetchPromise: Promise<void> | null = null;

  if (inFlightPromises.length > 0) {
    traceIncrement("aniListInFlightHits", inFlightPromises.length);
  }
  if (idsToFetch.length > 0) {
    traceIncrement("aniListCacheMisses", idsToFetch.length);
  }
  traceEvent("anilist-batch-lookup", {
    operationName: "AnimeBasicBatch",
    requestedCount: uniqueIds.length,
    cacheHits: cacheHitCount,
    inFlightHits: inFlightPromises.length,
    fetchCount: idsToFetch.length,
  });

  if (idsToFetch.length > 0) {
    batchFetchPromise = (async () => {
      try {
        const batchMedia = await fetchFromAniListBatch(
          ANIME_BASIC_BATCH_QUERY,
          { ids: idsToFetch }
        );

        const fetchTime = Date.now();

        const mediaMap = new Map<number, AniListAnime>();

        for (const raw of batchMedia) {
          const anime: AniListAnime = {
            ...raw,
            description: (raw as any).description ?? null,
            coverImage: raw.coverImage ?? {
              extraLarge: null,
              large: null,
            },
            bannerImage: raw.bannerImage ?? null,
            genres: raw.genres ?? [],
            synonyms: raw.synonyms ?? [],
            relations: raw.relations ?? {
              edges: [],
            },
          };

          animeBasicCache.set(anime.id, {
            data: anime,
            timestamp: fetchTime,
          });

          mediaMap.set(anime.id, anime);
        }

        for (const id of idsToFetch) {
          const deferred = deferredMap.get(id);
          const anime = mediaMap.get(id);

          if (anime) {
            resultsMap.set(id, anime);
            deferred?.resolve(anime);
          } else {
            deferred?.reject(
              new Error(
                `Anime with AniList ID ${id} was not found`
              )
            );
          }
        }
      } catch (err) {
        for (const id of idsToFetch) {
          deferredMap.get(id)?.reject(err);
        }

        throw err;
      } finally {
        for (const id of idsToFetch) {
          inFlightBasicRequests.delete(id);
        }
      }
    })();
  }

  const promisesToWait: Promise<any>[] = [];

  if (batchFetchPromise) {
    promisesToWait.push(batchFetchPromise);
  }

  for (const { id, promise } of inFlightPromises) {
    promisesToWait.push(
      promise
        .then((anime) => {
          resultsMap.set(id, anime);
        })
        .catch(() => {
          // Individual in-flight failure handled gracefully
        })
    );
  }

  try {
    await Promise.all(promisesToWait);
  } catch (err) {
    if (resultsMap.size === 0 && idsToFetch.length > 0) {
      throw err;
    }
  }

  return uniqueIds
    .map((id) => resultsMap.get(id))
    .filter((a): a is AniListAnime => Boolean(a));
}

/* =========================================
   Get Single Anime Basic Metadata
========================================= */

/**
 * Fetches lightweight basic anime metadata without heavy streamingEpisodes payload.
 * Deduplicates concurrent calls and caches results in memory.
 */

export async function getAnimeBasicById(
  anilistId: number
): Promise<AniListAnime> {
  const [anime] = await getAnimeBasicByIds([anilistId]);

  if (!anime) {
    throw new Error(
      `Anime with AniList ID ${anilistId} was not found`
    );
  }

  return anime;
}

/* =========================================
   Get Complete Anime Metadata
========================================= */

/**
 * Fetches complete anime metadata including streamingEpisodes and relations.
 * Deduplicates concurrent calls and caches results in memory.
 */

export async function getAnimeById(
  anilistId: number
): Promise<AniListAnime> {
  const now = Date.now();

  const cached = animeCache.get(anilistId);

  if (cached && now - cached.timestamp < CACHE_TTL_MS) {
    traceIncrement("aniListCacheHits");
    traceEvent("anilist-cache-hit", {
      operationName: "AnimeById",
      animeId: anilistId,
    });
    return cached.data;
  }

  const existingInFlight = inFlightRequests.get(anilistId);

  if (existingInFlight) {
    traceIncrement("aniListInFlightHits");
    traceEvent("anilist-in-flight-hit", {
      operationName: "AnimeById",
      animeId: anilistId,
    });
    return traceStep(
      "anilist-in-flight-wait",
      () => existingInFlight,
      { operationName: "AnimeById", animeId: anilistId }
    );
  }

  traceIncrement("aniListCacheMisses");

  const promise = (async () => {
    try {
      const data = await fetchFromAniList(
        ANIME_BY_ID_QUERY,
        { id: anilistId }
      );

      animeCache.set(anilistId, {
        data,
        timestamp: Date.now(),
      });

      // Also prime basic cache
      animeBasicCache.set(anilistId, {
        data,
        timestamp: Date.now(),
      });

      return data;
    } finally {
      inFlightRequests.delete(anilistId);
    }
  })();

  inFlightRequests.set(anilistId, promise);

  return promise;
}
