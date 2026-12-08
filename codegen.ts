import type { CodegenConfig } from "@graphql-codegen/cli";

/**
 * `schema.graphql` is written by `npm run schema`, which builds the runtime schema from the
 * Drizzle tables and prints it — so codegen always reads the same schema the server serves.
 * `npm run codegen` runs both in order.
 */
const scalars = {
  Date: "string",
  DateTime: "string",
  JSON: "unknown",
  UUID: "string",
  BigInt: "string",
};

const config: CodegenConfig = {
  schema: "./schema.graphql",
  documents: "./web/graphql/**/*.graphql",
  ignoreNoDocuments: true,
  generates: {
    // The field descriptions authored in `server/graphql/docs.ts`, as a runtime map. SDL
    // descriptions are otherwise compile-time only — they become JSDoc and vanish — so the app
    // would have to retype what an agent on `/mcp` already reads. See `web/lib/docs.ts`.
    "./web/__generated__/graphql/descriptions.ts": {
      plugins: ["@cubicecho/graphql-codegen-field-descriptions"],
    },
    "./web/__generated__/graphql/graphql.ts": {
      plugins: ["typescript-operations", "typed-document-node"],
      config: { scalars, useTypeImports: true, skipTypename: true, enumType: "native" },
    },
  },
};

export default config;
