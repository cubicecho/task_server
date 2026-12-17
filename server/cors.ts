import type { CORSOptions } from "graphql-yoga";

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
 * the operator happens to visit.
 *
 * A factory rather than yoga's own `origin` list: given one origin, yoga sends it to every
 * caller, and given several it sends `null` to the rest, where a request from an unlisted origin
 * should get no CORS headers at all.
 *
 * @param origins - The origins to let in, as `parseOrigins` reads them. `*` is every origin.
 * @returns `false` for no origins, which turns yoga's CORS plugin off; otherwise a factory that
 *   allows a listed origin, without credentials, and answers any other with nothing.
 */
export function graphqlCors(
  origins: readonly string[],
): CORSOptions | ((request: Request) => CORSOptions) {
  if (origins.length === 0) {
    return false;
  }
  const allowed = new Set(origins);
  const allowsAny = allowed.has(ANY_ORIGIN);
  return (request) => {
    const origin = request.headers.get("origin");
    const isAllowed = origin !== null && (allowsAny || allowed.has(origin));
    return isAllowed ? { origin, credentials: false } : false;
  };
}
