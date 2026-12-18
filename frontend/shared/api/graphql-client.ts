import { GraphQLClient } from "graphql-request";

const monitoredFetch: typeof fetch = async (input, init) => {
  const startTime = performance.now();

  // تحديد مصدر تنفيذ الطلب
  const environment =
    typeof window === "undefined" ? "SERVER" : "BROWSER";

  // محاولة استخراج اسم عملية GraphQL
  let operationName = "Unknown";

  try {
    const body = init?.body;

    if (typeof body === "string") {
      const parsedBody = JSON.parse(body);
      operationName = parsedBody.operationName ?? "Unnamed";
    }
  } catch {
    // نتجاهل فشل قراءة اسم العملية
  }

  try {
    const response = await fetch(input, init);

    const duration = Math.round(performance.now() - startTime);

    console.info("[AniList Request]", {
      environment,
      operationName,
      status: response.status,
      duration: `${duration}ms`,
      timestamp: new Date().toISOString(),
    });

    return response;
  } catch (error) {
    const duration = Math.round(performance.now() - startTime);

    console.error("[AniList Request Failed]", {
      environment,
      operationName,
      duration: `${duration}ms`,
      error,
    });

    throw error;
  }
};

export const graphqlClient = new GraphQLClient(
  "https://graphql.anilist.co",
  {
    fetch: monitoredFetch,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
  }
);
