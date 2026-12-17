import type { CORSOptions } from "graphql-yoga";

/**
 * Which other origins may call `/graphql` from a browser: none.
 *
 * `/graphql` is the operator's door on a server with no authentication, so a page that can
 * call it can do anything the operator can. Left to its default, graphql-yoga answers every
 * `Origin` with that origin and `allow-credentials`, which hands the operator API to any page
 * the operator happens to visit.
 *
 * @returns `false`, which turns yoga's CORS plugin off: no `access-control-*` headers at all.
 */
export function graphqlCors(): CORSOptions {
  return false;
}
