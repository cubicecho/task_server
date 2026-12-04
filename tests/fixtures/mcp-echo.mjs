import { appendFileSync } from "node:fs";
import { createMcpServer, inputRequired } from "@cubicecho/mcp-host";
import { serveStdio } from "@cubicecho/mcp-host/stdio";

// One line per process started. The pool is supposed to keep one child per configured server,
// and nothing it exposes can tell one child from two — so the children say so themselves.
if (process.env.MCP_ECHO_SPAWN_LOG) {
  appendFileSync(process.env.MCP_ECHO_SPAWN_LOG, `${process.pid}\n`);
}

/**
 * A stdio MCP server with three trivial tools, for the runner tests to connect to — more behind
 * the `MCP_ECHO_*` flags below.
 */
const tools = [
  { name: "ping", description: "replies pong", inputSchema: { type: "object", properties: {} } },
  {
    name: "echo",
    description: "echoes the text back",
    // A union type, so the tests see a real schema go through the sanitizer.
    inputSchema: { type: "object", properties: { text: { type: ["string", "null"] } } },
  },
  {
    name: "add",
    description: "adds two numbers",
    inputSchema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    },
  },
  // A tool that waits for longer than any test does, behind `MCP_ECHO_SLOW` so that the suites
  // which count this server's tools still see three. It answers only if nobody cancels it.
  ...(process.env.MCP_ECHO_SLOW
    ? [{ name: "slow", description: "takes a minute", inputSchema: { type: "object" } }]
    : []),
  // A tool that says what it made the way MCP says it, behind `MCP_ECHO_LINKS` for the same
  // reason: a `resource_link` to `uri`, with the fields a run's artifact row keeps.
  ...(process.env.MCP_ECHO_LINKS
    ? [
        {
          name: "write",
          description: "writes a document and links to it",
          inputSchema: {
            type: "object",
            properties: { uri: { type: "string" }, title: { type: "string" } },
            required: ["uri"],
          },
        },
      ]
    : []),
  // Two tools that take a moment, behind `MCP_ECHO_TIMED`: one that says it only reads and one
  // that says it does not. Each notes when it started and finished in `MCP_ECHO_TIMING_LOG`, so
  // a test can see which calls overlapped — which only the child can witness.
  ...(process.env.MCP_ECHO_TIMED
    ? [
        {
          name: "look",
          description: "reads something, slowly",
          inputSchema: { type: "object", properties: { tag: { type: "string" } } },
          annotations: { readOnlyHint: true },
        },
        {
          name: "poke",
          description: "changes something, slowly",
          inputSchema: { type: "object", properties: { tag: { type: "string" } } },
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
      ]
    : []),
  // A tool that logs at four levels before it answers, behind `MCP_ECHO_LOGGING`, which also
  // declares the `logging` capability: a client only sets a level on a server that declared it,
  // and the SDK then drops what is quieter than that level on this side of the pipe.
  ...(process.env.MCP_ECHO_LOGGING
    ? [
        {
          name: "grumble",
          description: "logs at debug, info, warning and error, then `warnings` more warnings",
          inputSchema: { type: "object", properties: { warnings: { type: "number" } } },
        },
      ]
    : []),
  // A tool that stops to ask the client for a folder before it answers, behind `MCP_ECHO_ELICIT`.
  // It answers with what it was told, so a test reads the client's reply off the tool result —
  // and the SDK refuses to send the question at all to a client that did not declare it.
  ...(process.env.MCP_ECHO_ELICIT
    ? [
        {
          name: "ask",
          description: "asks which folder to write to, then says what it was told",
          inputSchema: { type: "object", properties: {} },
        },
      ]
    : []),
];

/**
 * Prompt templates, behind `MCP_ECHO_PROMPTS` so that a test can have a server that offers none.
 *
 * The capability is what a client reads before it asks — the SDK refuses `prompts/list` against
 * a server that never declared it — so the two have to move together, which is why the flag
 * gates the capability rather than only the handlers.
 */
const prompts = [
  {
    name: "greet",
    title: "Greet somebody",
    description: "Says hello to a name you give it",
    arguments: [
      { name: "who", description: "The name to greet", required: true },
      { name: "mood", description: "How warmly" },
    ],
  },
  { name: "worked-example", description: "Two messages, to be flattened into one" },
  { name: "attached", description: "Content that is not text at all" },
];

/** What each template expands to. A list of messages, which is what the protocol answers with. */
const expand = {
  greet: (args) => [
    { role: "user", content: { type: "text", text: `Say hello to ${args.who ?? "nobody"}.` } },
  ],
  "worked-example": () => [
    { role: "assistant", content: { type: "text", text: "Here is how I would answer." } },
    { role: "user", content: { type: "text", text: "Now do it for mine." } },
  ],
  attached: () => [
    { role: "user", content: { type: "resource", resource: { uri: "doc://a", text: "A" } } },
    // Real base64: the SDK validates the field, and a placeholder is refused before it ships.
    { role: "user", content: { type: "image", mimeType: "image/png", data: "aGk=" } },
  ],
};

/**
 * What `completion/complete` suggests for `greet`'s arguments, behind `MCP_ECHO_COMPLETIONS` and
 * for the prompts' reason. `who` is a prefix match over a few names; `mood` is narrowed by the
 * `who` already filled in, which is the whole point of the request carrying a context.
 */
const NAMES = ["Ada", "Alan", "Grace"];
const MOODS = { Ada: ["fond", "wry"] };
const completions = (argument, context) =>
  argument.name === "path"
    ? ["notes/plan.md", "notes/weekly.md"].filter((path) => path.startsWith(argument.value))
    : argument.name === "who"
      ? NAMES.filter((name) => name.toLowerCase().startsWith(argument.value.toLowerCase()))
      : argument.name === "mood"
        ? (MOODS[context?.arguments?.who] ?? ["polite"])
        : [];

/**
 * What `resources/read` answers, behind `MCP_ECHO_RESOURCES` and for the prompts' reason: the
 * capability is what a client checks before it asks, so it moves with the handler. A uri under
 * `bin://` is answered as a blob, one under `big://` as more text than a prompt takes, one under
 * `missing://` as a document the server does not have, and any other as markdown that names the
 * uri it was asked for. Each read is a line in `MCP_ECHO_READ_LOG`, when a test asks, for the
 * call log's reason.
 */
const resource = (uri) => {
  if (process.env.MCP_ECHO_READ_LOG) {
    appendFileSync(process.env.MCP_ECHO_READ_LOG, `${uri}\n`);
  }
  if (uri.startsWith("missing://")) {
    throw new Error(`no resource at ${uri}`);
  }
  if (uri.startsWith("bin://")) {
    return { uri, mimeType: "image/png", blob: "aGk=" };
  }
  if (uri.startsWith("big://")) {
    return { uri, mimeType: "text/plain", text: "x".repeat(100_000) };
  }
  return { uri, mimeType: "text/markdown", text: `# ${uri}\n\nRead back from the echo server.` };
};

/** What `resources/list` and `resources/templates/list` offer, for the picker. */
const listedResources = [
  { uri: "doc://notes/plan.md", name: "plan.md", title: "The plan", mimeType: "text/markdown" },
];
const listedTemplates = [
  {
    uriTemplate: "doc://{+path}",
    name: "doc",
    description: "Any document, by its path",
    mimeType: "text/markdown",
  },
];

/**
 * Who called, once per connection, when a test asks for it. It is the whole of what a dialled
 * server learns about who is calling it, and nothing on the pool's side of the connection can
 * read it back — so, like the spawn log above, the child is the only witness. A 2025-era client
 * says it in the handshake; a modern-era one says it on every request, and the first is noted.
 */
let clientNoted = false;
/** The per-request envelope key a modern-era client names itself under. */
const CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const noteClient = (client) => {
  if (process.env.MCP_ECHO_CLIENT_LOG && client && clientNoted === false) {
    clientNoted = true;
    appendFileSync(process.env.MCP_ECHO_CLIENT_LOG, `${client.name}/${client.version}\n`);
  }
};

/**
 * Fills one instance. `serveStdio` builds one per connection, on whichever era the client opened
 * with, so everything below is written once for both. The low-level handlers serve the tool
 * list as given, unvalidated, which is what lets `echo` keep its union type.
 */
const register = (mcpServer, { era }) => {
  const server = mcpServer.server;
  if (era === "legacy") {
    server.oninitialized = () => noteClient(server.getClientVersion());
  }
  server.setRequestHandler("tools/list", (_request, ctx) => {
    noteClient(ctx.mcpReq.envelope?.[CLIENT_INFO]);
    return { tools };
  });
  // Every call as one JSON line, when a test asks. A hook's call reaches the server and nothing
  // else — it is not a run event and not a tool call on the run — so the child is its witness too.
  server.setRequestHandler("tools/call", (request, ctx) => {
    noteClient(ctx.mcpReq.envelope?.[CLIENT_INFO]);
    if (process.env.MCP_ECHO_CALL_LOG) {
      appendFileSync(
        process.env.MCP_ECHO_CALL_LOG,
        `${JSON.stringify({ name: request.params.name, arguments: request.params.arguments ?? {} })}\n`,
      );
    }
    if (request.params.name === "slow") {
      return waitForCancel(ctx.mcpReq.signal).then(() => reply(request));
    }
    if (request.params.name === "write") {
      return written(request);
    }
    if (request.params.name === "look" || request.params.name === "poke") {
      return timed(request);
    }
    if (request.params.name === "grumble") {
      return grumble(request, ctx);
    }
    if (request.params.name === "ask") {
      return ask(ctx);
    }
    return reply(request);
  });
  registerPrompts(server);
  registerCompletions(server);
  registerResources(server);
};

/** `grumble`: one message at each of four levels, then as many extra warnings as asked. */
const grumble = async (request, ctx) => {
  for (const level of ["debug", "info", "warning", "error"]) {
    await ctx.mcpReq.log(level, `${level} from grumble`, "grumble");
  }
  const extra = Number(request.params.arguments?.warnings ?? 0);
  for (let index = 0; index < extra; index++) {
    await ctx.mcpReq.log("warning", `warning ${index + 1}`);
  }
  return reply(request);
};

/**
 * `ask`: one form, two fields, and the client's answer as the result. Asked as an input request,
 * which the SDK sends as a question to a 2025-era client and hands back in the result to a
 * modern-era one; either way the call comes back here with the answer.
 */
const ask = (ctx) => {
  const answer = ctx.mcpReq.inputResponses?.folder;
  if (answer?.action === undefined) {
    return inputRequired({
      inputRequests: {
        folder: inputRequired.elicit({
          message: "Which folder should I write to?",
          requestedSchema: {
            type: "object",
            properties: {
              folder: { type: "string", description: "Where the file goes" },
              overwrite: { type: "boolean" },
            },
            required: ["folder"],
          },
        }),
      },
    });
  }
  return { content: [{ type: "text", text: `answered ${answer.action}` }] };
};

/** `look` and `poke`: a tenth of a second's work, bracketed in the timing log. */
const timed = async (request) => {
  const note = (at) => {
    if (process.env.MCP_ECHO_TIMING_LOG) {
      const { tag } = request.params.arguments ?? {};
      const line = JSON.stringify({ at, name: request.params.name, tag });
      appendFileSync(process.env.MCP_ECHO_TIMING_LOG, `${line}\n`);
    }
  };
  note("start");
  await new Promise((resolve) => setTimeout(resolve, 100));
  note("end");
  return reply(request);
};

/**
 * Sleeps a minute, or until the client sends `notifications/cancelled` for the request — which
 * the SDK turns into `signal` aborting. A cancellation reaches the server and nothing else, so it
 * goes in `MCP_ECHO_CANCEL_LOG` for a test to read, as the calls do above.
 */
const waitForCancel = (signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, 60_000);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      if (process.env.MCP_ECHO_CANCEL_LOG) {
        appendFileSync(process.env.MCP_ECHO_CANCEL_LOG, `${String(signal.reason)}\n`);
      }
      resolve();
    });
  });

/**
 * `write`'s answer: what the model reads, and a link to what it made beside it. One whose
 * `audience` leaves out the user is the model's alone, and the host is never handed it.
 */
const written = (request) => {
  const { uri, title } = request.params.arguments ?? {};
  return {
    content: [
      { type: "text", text: `wrote ${uri}` },
      {
        type: "resource_link",
        uri,
        name: String(uri).split("/").pop(),
        ...(title ? { title } : {}),
        mimeType: "text/markdown",
        description: "a document the echo server wrote",
        annotations: { audience: ["user", "assistant"], lastModified: "2026-11-01T12:00:00Z" },
        _meta: { "com.cubicecho/webUrl": `https://echo.test/view?uri=${uri}` },
      },
      {
        type: "resource_link",
        uri: `${uri}#scratch`,
        name: "scratch",
        annotations: { audience: ["assistant"] },
      },
    ],
  };
};

const reply = (request) => ({
  content: [
    {
      type: "text",
      text: `${request.params.name}(${JSON.stringify(request.params.arguments ?? {})})`,
    },
  ],
});

/** The prompt handlers, behind their flag. */
const registerPrompts = (server) => {
  if (!process.env.MCP_ECHO_PROMPTS) {
    return;
  }
  // `MCP_ECHO_PROMPT_PAGE` pages the listing that many to a page, with the next offset as the
  // cursor: a client that reads one page sees the first few templates as all of them.
  const pageSize = Number(process.env.MCP_ECHO_PROMPT_PAGE) || prompts.length;
  server.setRequestHandler("prompts/list", (request) => {
    const start = Number(request.params?.cursor ?? 0);
    const end = start + pageSize;
    return {
      prompts: prompts.slice(start, end),
      ...(end < prompts.length ? { nextCursor: String(end) } : {}),
    };
  });
  server.setRequestHandler("prompts/get", (request) => {
    const messages = expand[request.params.name];
    if (!messages) {
      throw new Error(`no prompt named ${request.params.name}`);
    }
    return { messages: messages(request.params.arguments ?? {}) };
  });
};

/** The completion handler, behind its flag. */
const registerCompletions = (server) => {
  if (!process.env.MCP_ECHO_COMPLETIONS) {
    return;
  }
  server.setRequestHandler("completion/complete", (request) => {
    const values = completions(request.params.argument, request.params.context);
    return { completion: { values, total: values.length, hasMore: false } };
  });
};

/** The resource handlers, behind their flag. */
const registerResources = (server) => {
  if (!process.env.MCP_ECHO_RESOURCES) {
    return;
  }
  server.setRequestHandler("resources/read", (request) => ({
    contents: [resource(request.params.uri)],
  }));
  server.setRequestHandler("resources/list", () => ({ resources: listedResources }));
  server.setRequestHandler("resources/templates/list", () => ({
    resourceTemplates: listedTemplates,
  }));
};

const factory = createMcpServer({
  name: "echo",
  version: "0.0.1",
  // What the handshake tells a client about using this server, when a test gives it some.
  ...(process.env.MCP_ECHO_INSTRUCTIONS ? { instructions: process.env.MCP_ECHO_INSTRUCTIONS } : {}),
  capabilities: {
    tools: {},
    ...(process.env.MCP_ECHO_PROMPTS ? { prompts: {} } : {}),
    ...(process.env.MCP_ECHO_COMPLETIONS ? { completions: {} } : {}),
    ...(process.env.MCP_ECHO_RESOURCES ? { resources: {} } : {}),
    ...(process.env.MCP_ECHO_LOGGING ? { logging: {} } : {}),
  },
  register,
});

// Both eras, settling on the modern one for a client that asks for it. `MCP_ECHO_LEGACY` serves only
// the 2025 handshake, so a suite can run against each era.
if (process.env.MCP_ECHO_LEGACY) {
  const { StdioServerTransport } = await import("@modelcontextprotocol/server/stdio");
  await (await factory({ era: "legacy" })).connect(new StdioServerTransport());
} else {
  serveStdio(factory);
}
