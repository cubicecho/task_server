import type { CORSOptions, Plugin } from "graphql-yoga";

/** The `CORS_ORIGINS` entry that lets every origin in. */
const ANY_ORIGIN = "*";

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
 * Which other origins may call `/graphql` from a browser.
 *
 * `/graphql` is the operator's door on a server with no authentication, so a page that can
 * call it can do anything the operator can. Left to its default, graphql-yoga answers every
 * `Origin` with that origin and `allow-credentials`, which hands the operator API to any page
 * the operator happens to visit. A request from an origin not listed gets no CORS headers.
 *
 * @param origins - The origins to let in, as `parseOrigins` reads them. `*` is every origin.
 * @returns The `cors` and `plugins` options for `createYoga`. With no origins, `cors` is `false`,
 *   which turns yoga's CORS plugin off. Otherwise `cors` allows a listed origin, without
 *   credentials, and the plugin marks every response `Vary: Origin`, since what it carries then
 *   depends on the caller's origin.
 */
export function graphqlCors(origins: readonly string[]): {
  cors: CORSOptions | ((request: Request) => CORSOptions);
  plugins: Plugin[];
} {
  if (origins.length === 0) {
    return { cors: false, plugins: [] };
  }
  const allowed = new Set(origins);
  const allowsAny = allowed.has(ANY_ORIGIN);
  return {
    cors: (request) => {
      const origin = request.headers.get("origin");
      const isAllowed = origin !== null && (allowsAny || allowed.has(origin));
      return isAllowed ? { origin, credentials: false } : false;
    },
    plugins: [varyOnOrigin],
  };
}

/** Adds `Origin` to a response's `Vary`, after yoga's CORS plugin has written its own. */
const varyOnOrigin: Plugin = {
  onResponse({ response }) {
    response.headers.append("vary", "Origin");
  },
};
