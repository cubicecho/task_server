import type { CORSOptions, Plugin } from "graphql-yoga";

/** The `CORS_ORIGINS` entry that lets every origin in. */
const ANY_ORIGIN = "*";

/** The media types a GraphQL POST may have. A browser preflights both across origins. */
const JSON_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "application/json",
  "application/graphql+json",
]);

const UNSUPPORTED_MEDIA_TYPE = 415;

/**
 * Reads a comma-separated list of origins, such as `CORS_ORIGINS`.
 *
 * @param value - The raw setting; unset or blank is no origins.
 * @returns Each entry trimmed and without a trailing `/`, which a browser's `Origin` never has.
 *   Empty entries are dropped.
 */
export function parseOrigins(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim().replace(/\/+$/, ""))
    .filter((entry) => entry !== "");
}

/**
 * The `createYoga` options that decide which pages may use `/graphql` from a browser.
 *
 * @param origins - The origins to let in, as `parseOrigins` reads them. `*` is every origin.
 * @returns The `cors` and `plugins` options. An origin not listed gets no CORS headers.
 *
 * @remarks
 * `/graphql` has no authentication, so a page that can call it is the operator. CORS headers only
 * cover requests a browser preflights, and it sends a form post without one, so a POST that is not
 * JSON is refused whatever the origin. With origins listed, every response is `Vary: Origin`.
 */
export function crossOriginOptions(origins: readonly string[]): {
  cors: CORSOptions | ((request: Request) => CORSOptions);
  plugins: Plugin[];
} {
  if (origins.length === 0) {
    return { cors: false, plugins: [jsonPostsOnly] };
  }
  const allowed = new Set(origins);
  const allowsAny = allowed.has(ANY_ORIGIN);
  return {
    cors: (request) => {
      const origin = request.headers.get("origin");
      const isAllowed = origin !== null && (allowsAny || allowed.has(origin));
      return isAllowed ? { origin, credentials: false } : false;
    },
    plugins: [jsonPostsOnly, varyOnOrigin],
  };
}

/** Adds `Origin` to a response's `Vary`, after yoga's CORS plugin has written its own. */
const varyOnOrigin: Plugin = {
  onResponse({ response }) {
    response.headers.append("vary", "Origin");
  },
};

/** Refuses a POST that is not JSON, before yoga parses its body. */
const jsonPostsOnly: Plugin = {
  onRequest({ request, fetchAPI, endResponse }) {
    const [mediaType = ""] = (request.headers.get("content-type") ?? "").split(";");
    const isJson = JSON_MEDIA_TYPES.has(mediaType.trim().toLowerCase());
    if (request.method === "POST" && !isJson) {
      endResponse(
        new fetchAPI.Response("Send GraphQL as application/json.", {
          status: UNSUPPORTED_MEDIA_TYPE,
        }),
      );
    }
  },
};
