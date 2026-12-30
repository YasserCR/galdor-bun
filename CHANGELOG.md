# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Pre-1.0 conventions: minor versions (v0.x.0) may introduce breaking changes;
patch versions (v0.x.y) are reserved for backward-compatible fixes and release
hygiene (docs, build metadata).

## [Unreleased]

## [0.7.1] - 2026-12-29

### Fixed

- **`@galdor/core` agent: an empty plan ends Plan-and-Execute.** A planner
  that returned `[]` failed the run with "execute node reached with empty
  plan". The run now ends after the planner, with no error, no step run and
  an empty `final`.
- **`@galdor/core` skill: frontmatter errors name the right line.** An error
  in the value written on a key's own line (a tag, an unclosed flow
  collection, a bad block header, a quoted value that never closes) named the
  line after it. Errors in a quoted value name the line it opens on.
- **`@galdor/core` skill: quoted frontmatter values fold as YAML 1.2 does.** A
  backslash at the end of a line inside double quotes escapes the line break,
  so the lines join with nothing between them ("abc\" then "def" gives
  "abcdef", not "abc def"). An escaped space or tab at the end of a line is
  kept.
- **`@galdor/core` memory: `Recursive` chunks stay within `size`.** With
  `overlap` set, the text carried over from the previous chunk was added in
  full, so a chunk could run past `size`. The carried text is now shortened to
  fit, and text with no separator to split on is cut every `size - overlap`
  code points so its chunks still overlap.
- **`@galdor/core` graph: `afterRun` sees why a stream stopped.** A consumer
  that left a stream early (`break`, `return()`) made `afterRun` get no error,
  as for a finished run. It now gets a `RunAbortedError` carrying the signal's
  reason, or a "stream closed by the consumer" reason when nothing was
  aborted.
- **`@galdor/provider-openai` and `@galdor/provider-deepseek`: an image sent
  with no text no longer carries an empty text part.** A blank text part
  beside an image went out as a text part with no text (`input_text` on the
  Responses API), which the API rejects; since the message stays in the
  history, every later request of the thread failed too. Blank text parts are
  now left out, as `@galdor/provider-anthropic` does, and text with content is
  sent verbatim. On Chat Completions, an assistant turn holding only reasoning
  and blank text is sent with no content when it has tool calls and with
  `content: ""` when it has none, never as an empty list.

## [0.7.0] - 2026-12-17

### Security

- **`zod` raised to `^4.6.6`** in every package that depends on it. Earlier
  releases can exhaust memory while validating oversized constrained
  collections
  ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)).

### Added

- **`@galdor/provider-openai`: the Responses API.** Set `api: API.Responses`
  to send requests to `/v1/responses` instead of `/v1/chat/completions`, which
  stays the default. OpenAI's GPT-6 models need it to use function tools with
  reasoning. Requests are sent with `store: false`, and the encrypted
  reasoning comes back as signed thinking parts that carry the model's
  reasoning across tool calls when the assistant message is sent back; the
  encrypted reasoning is asked for only from models that reason, since OpenAI
  rejects the request for the GPT-4, GPT-3.5 and ChatGPT models. Streaming,
  tools, structured output, vision and reasoning are supported;
  stop sequences are rejected, because the API has none. `@galdor/providerset`
  selects this mode with the provider name `openai-responses`.
- **`@galdor/core/compact`: context compaction.** `window` keeps the latest
  messages; `summarize` replaces older turns with a model-written summary once
  the conversation passes a token threshold, can keep chosen tool results word
  for word, and reports the tokens it spent. Neither separates a tool call
  from its results.
- **`@galdor/core/skill`: Agent Skills.** Loads `SKILL.md` skill directories in
  the open Agent Skills format. `scan` finds skills under several roots in
  priority order and is lenient the way agent clients are expected to be,
  reporting what it let through in `warnings`; `validate` applies the
  specification's rules. `SkillSet.prompt` lists the skills for the system
  prompt, and `SkillSet.tools` gives the model `activate_skill`, which returns
  a skill's instructions and file list, and `read_skill_file`, which reads a
  bundled file without leaving the skill's directory. Scripts are never run.
- **`@galdor/core/agent`: compaction, budgets, approvals, client tools and
  streaming.**
  - `compact` shortens the conversation before each model call.
  - `State.usage` totals the run's tokens; `tokenBudget` stops the loop once
    it is reached, and `run` throws `TokenBudgetError`.
  - `needsApproval` picks tool calls a person must approve. `approve` asks
    while the run waits; without it the run pauses with the graph's
    `InterruptedError`, whose `state` is the paused `State`. Read the waiting
    calls with `pendingToolCalls`, put decisions in `State.approvals`, and
    continue through `resume` or by invoking again with that state. Denied
    calls reach the model as a denial. Resuming without a decision for every
    waiting call fails with `ApprovalPendingError`.
  - `clientTools` declares tools the caller runs: the loop stops with their
    calls waiting, and `run` throws `ClientToolCallsError` carrying them.
  - `onStream` streams each model call and passes on every event.
- **`@galdor/core/observability`: GenAI client metrics.** With a `meter` in
  `InstrumentOptions`, the wrappers record inference duration, time to first
  chunk, per-call token histograms, token usage counters (input, output, cache
  read, cache write, reasoning) and tool execution duration, with the
  conventions' names, attributes and bucket boundaries. `instrumentTool` and
  `instrumentRegistry` now take the same options as `instrumentProvider`.
- **`@galdor/core/observability`: `asAgent`.** Passed to `traceHooks`, it names
  the run span `invoke_agent {name}` with `gen_ai.agent.name` and
  `gen_ai.agent.description`, and stamps the agent name on the provider and
  tool spans and metrics inside the run. `withAgentName` does the same for
  spans started under a context, without a graph.
- **`@galdor/core/observability`: `decodeInputMessages`,
  `decodeOutputMessages`, `decodeToolDefinitions` and `operationOf`** read
  recorded spans back: the first three turn the content attributes into
  `schema` values, `operationOf` tells which operation a stored span records,
  for runs recorded by this and earlier versions.
- **`Response.id` and `Event.responseId`**, the provider's identifier for the
  response, filled by the Anthropic, OpenAI (both APIs) and Gemini adapters
  and recorded as `gen_ai.response.id`.
- **`Usage.reasoningTokens`**, the output tokens spent reasoning, filled by the
  OpenAI (both APIs) and Gemini adapters when they report them.
- **`usageAdd`** sums the usage of several calls.
- **`withCallId` and `callIdFromContext`.** `executeCalls` puts the model's call
  ID in the context of each tool it runs.
- **`ReasoningEffort` gains `"xhigh"` and `"max"`**, accepted by recent Claude
  and OpenAI reasoning models.

- **`@galdor/mcp`: MCP 2026-07-28, the stateless revision.** Every request
  carries its protocol version, client identity and capabilities in `_meta`,
  with no handshake. The server answers `server/discover`, puts `resultType`
  and its identity on every result and `ttlMs` and `cacheScope` on lists, and
  rejects an unsupported version with `-32022` and the versions it supports.
  It keeps serving clients of the handshake-based revisions (2024-11-05
  through 2025-11-25) through `initialize`, now with `ping`.
  `Client.initialize` probes with `server/discover` and falls back to
  `initialize` against an older server. Also new:
  - Tool descriptions carry `title`, `annotations`, `outputSchema` and
    `icons`; `Server.describeTool` fills them in, and a tool with an output
    schema returns `structuredContent`. `Server.instructions` and
    `Server.toolsTtlMs` set the guidance and the tool-list cache hint.
  - `Client.callToolResult` returns the whole result (`ToolResult`): text,
    image, audio and resource content, structured content and `isError`.
    `Client.serverCapabilities` and `Client.instructions` report what the
    server advertised. `listTools` follows pagination cursors.
  - Aborting a call's signal cancels it on the server:
    `notifications/cancelled` over stdio, closing the request over
    Streamable HTTP. The server aborts the signal the tool runs under, on Bun
    and on Node.
  - Streamable HTTP sends and validates the `MCP-Protocol-Version`,
    `Mcp-Method`, `Mcp-Name` and `Mcp-Param-{Name}` headers (a mismatch is a
    400 with `-32020`), and answers an unknown method with 404. Any number of
    clients can share the server endpoint, reusing each other's request ids.
  - `InputRequiredError`, `LegacyProtocolVersion`, the `Implementation` type,
    `toolDisplayName`, and the error codes `ErrCodeHeaderMismatch`,
    `ErrCodeMissingClientCapability` and `ErrCodeUnsupportedVersion`.
- **`@galdor/a2a`: Agent2Agent protocol 1.0.** The server publishes the card at
  `/.well-known/agent-card.json` with `supportedInterfaces`, cached for five
  minutes behind an `ETag`, with defaults for the fields 1.0 requires. It
  answers `SendMessage` (with `returnImmediately`), `GetTask`, `ListTasks`
  (context, state and time filters, page tokens), `CancelTask`, which aborts
  the handler's signal, and `GetExtendedAgentCard`. With
  `capabilities.streaming` it also answers `SendStreamingMessage` and
  `SubscribeToTask` as Server-Sent Events; `setStatus`, `addArtifact` and
  `appendArtifact` send a handler's changes as they happen. Requests must
  declare `A2A-Version: 1.0` (`-32009` otherwise) and every required extension
  (`-32008`). Errors carry `google.rpc.ErrorInfo` or `BadRequest` details.
  Parts hold text, raw bytes, a URL or JSON data (`textPart`, `filePart`,
  `urlPart`, `dataPart`, `partKind`). `server.close()` stops handlers and
  streams, and `listen` serves the agent with `Bun.serve` under Bun and
  `node:http` under Node.
- **`@galdor/a2a`: a client method per operation.** `sendMessage`;
  `sendStreamingMessage` and `subscribeToTask` as async iterables;
  `listTasks`, `cancelTask`, `getExtendedAgentCard` and the push-configuration
  methods. `Client.fromCard` picks the card's JSON-RPC interface and tenant,
  and the `tenant`, `extensions` and per-call `signal` and `ctx` options are
  new. `RPCError.reason` is the error's `ErrorInfo` reason.
- **`@galdor/a2a`: trace propagation across agents.** A client with `tracer`
  runs each call in a client span and sends its trace context in the W3C
  `traceparent` header. A server with `tracer` continues that trace in a server
  span that the handler's `RunContext` carries, so the remote agent's spans
  join the caller's trace. Both are off unless set.
- **`@galdor/memory-okf`: Open Knowledge Format v0.3.** `loadBundle` returns
  typed concepts (`bundle.all`, `bundle.lookup`): sources with their
  credibility signals and a usage window, `generated` and `verified`, `status`,
  `superseded_by` and `stale_after`, and the Attested Computation contract
  (`runtime`, `parameters`, `computation`, `executor`, `attester`). Keys the
  format does not define are kept as extensions at every level. `trust()`,
  `current()` and `stale()` report the trust tier, lifecycle and freshness;
  `bundle.computation` and `bundle.attestable` locate and check an attested
  computation. Footnote citations are joined to `sources`. The root
  `index.md` exposes `title`, `description`, `license` and extension keys.
- **`@galdor/memory-okf`: the `okf_read` tool.** `newReadTool(bundle)` reads one
  concept in full: its body, status, trust tier and replacement, and the
  concepts it links to and is linked from. Bodies over 64 KiB are cut and
  marked `truncated`. Register it next to `okf_search` or `okf_browse`.
- **`@galdor/memory-okf`: retrieval by lifecycle and trust.** `FilterCurrent`,
  `FilterMinTrust` and `FilterFresh` filter the store (`OkfStore.now` is the
  clock). `okf_search` takes `current_only`, `min_trust` and `fresh_only`, and
  each hit reports its `status`, `trust`, `stale_after` and `superseded_by`;
  `okf_browse` reports each concept's status.
- **`@galdor/memory-okf`: format-preserving writes and coded findings.**
  `marshalConcept` keeps a concept's frontmatter as written and rewrites only
  the keys that changed, so an untouched concept is written back byte for
  byte; `writeBundle` keeps the root `index.md` frontmatter the same way.
  `validate` follows the v0.3 conformance rules, and each `Problem` carries
  the reference validator's `code` and a `line`. `"info"` is a new severity,
  `validateAt(now)` fixes the clock, and `formatProblem` renders a finding.
- **`@galdor/agui`: serve an agent over AG-UI 1.0.** `newHandler` returns a
  fetch handler that runs a ReAct agent for each posted `RunAgentInput` and
  streams the run back as server-sent events: text and tool-call arguments as
  they are generated, server tool results as `TOOL_CALL_RESULT`, and token
  usage on `RUN_FINISHED`. Tools the client sends are offered to the model and
  left for the client, which the run reports in `pendingToolCallIds`; calls
  that need approval end the run with an `interrupt` outcome that the client
  answers through `resume`. Tools read the client's `state` and
  `forwardedProps` with `inputFromContext`. It mounts on `Bun.serve`, and on
  `node:http` through `nodeListener`; a client that disconnects stops the run.
- **`@galdor/temporalagent`: run an agent as a durable Temporal workflow.** The
  ReAct loop runs as a Temporal workflow, and every model call and tool call
  is an activity on a worker, where the provider, its credentials and the
  tools stay. Tool approvals arrive as the `galdor.approve` update, whose
  validator rejects a call id that is not waiting; the `galdor.state` query
  returns the conversation, usage and the calls waiting for a decision.
  Failures a retry cannot fix (bad credentials, invalid requests, a full
  context window, a reply an output guard blocked) are non-retryable failures
  of type `galdor.ModelError` or `galdor.Blocked`. Model calls heartbeat, and
  the run continues as new when the server suggests it. `workerOptions` wires
  the workflow and activities into a worker, and `defineAgentWorkflow` sets
  activity options from a workflows module of your own. Built on the Temporal
  TypeScript SDK 1.28: supported on Node, experimental on Bun 1.4 or later.
- **Provider tools: web search, URL fetch and code execution run by the
  provider.** Declare them on `Request.providerTools` or the agent's
  `providerTools` by kind (`ProviderToolKind.WebSearch`, `WebFetch`,
  `CodeExecution`), or pass the provider's own declaration in `native`. What
  the tools did comes back in the message content as `provider_tool_call` and
  `provider_tool_result` parts (`ProviderToolContent`: input, sources, output,
  error, container), and goes back unchanged to the provider that produced it;
  other adapters leave it out. Cited answers carry `grounding` on the text
  part; a citation's `start` and `end` are string indices, so
  `text.slice(start, end)` is the cited span. `usage.webSearches` counts
  searches where the provider reports them. `capabilities().providerTools`
  says whether an adapter runs any; a request with provider tools on one that
  does not fails with an `UnsupportedError`. See
  [Provider tools](docs/concepts/provider-tools.md).
  - `@galdor/provider-anthropic`: web search, web fetch and code execution,
    with the code-execution container reused across turns. With a forced
    structured-output tool, the declared provider tools stay on the request,
    so a history that used them is accepted.
  - `@galdor/provider-openai` with the Responses API: web search and code
    execution.
  - `@galdor/provider-google`: Google Search, URL context and code execution,
    also together with function tools.
- **`StopReason.PauseTurn`.** A provider that pauses a long turn reports it;
  the ReAct agent resumes the turn on its own, each resumption counting toward
  `maxIterations` and `tokenBudget`.
- **Provider tools in plan-and-execute and durable runs.** `providerTools` on
  a plan-and-execute config gives them to the executor of each step, and on a
  `@galdor/temporalagent` `Input` to every model call of the workflow, which
  resumes a paused turn as the ReAct agent does.
- **`@galdor/provider-deepseek`: a native DeepSeek adapter.** It speaks
  DeepSeek's own Chat Completions API: thinking stays off unless
  `request.reasoning` enables it, the model's thinking goes back on later turns
  as DeepSeek requires with tools, web search and URL reading run as provider
  tools with cited answers, and prompt cache hits are reported. With function
  tools, web search runs through a function the adapter answers with a
  separate search request, because DeepSeek's model often skipped the search
  when a turn also needed a function.
- **Observability and replay know provider tools.** Provider spans record
  `galdor.usage.web_searches`, and with content capture the request's provider
  tools as `galdor.request.provider_tools`; provider tool parts and citations
  are kept in the recorded messages. Replay fingerprints include provider
  tools; fixtures recorded without them keep matching.

### Changed

- **Breaking for trace queries: telemetry follows the OpenTelemetry GenAI
  semantic conventions (v1.45.0).** Span names, span kinds, attributes and the
  recorded content are the ones the conventions define, so dashboards, alerts
  and queries built on the previous names need updating. The dashboard,
  `scry` and replay read runs recorded in either form.

  | Before | Now |
  |---|---|
  | span `galdor.provider.generate`, `galdor.provider.stream` | `chat {model}`, kind `CLIENT` |
  | span `galdor.tool.execute` | `execute_tool {tool}`, kind `INTERNAL` |
  | span `galdor.graph.run` | `invoke_workflow`, or `invoke_agent {name}` with `asAgent` |
  | `gen_ai.system`, `galdor.provider.name` (adapter name) | `gen_ai.provider.name` (`anthropic`, `openai`, `gcp.gemini`, `aws.bedrock`, ...) |
  | `gen_ai.prompt` (galdor JSON) | `gen_ai.input.messages` |
  | `gen_ai.completion` (galdor JSON) | `gen_ai.output.messages` |
  | `gen_ai.reasoning` | `reasoning` parts in `gen_ai.output.messages` |
  | `gen_ai.request.tools` | `gen_ai.tool.definitions` |
  | `gen_ai.request.tool_choice` | `galdor.request.tool_choice` |
  | `gen_ai.response.finish_reasons` = galdor stop reason | `gen_ai.response.finish_reasons` = `["stop"]`, `["length"]`, `["tool_call"]`, `["content_filter"]`; galdor's reason in `galdor.response.stop_reason` |
  | `gen_ai.tool.input_size_bytes`, `output_size_bytes` | `galdor.tool.input_size_bytes`, `output_size_bytes` |

  New on model-call spans: `gen_ai.operation.name`, `gen_ai.output.type`,
  `gen_ai.response.id`, `gen_ai.request.max_tokens`, `temperature`, `top_p`,
  `stop_sequences`, the cache and reasoning token counts,
  `gen_ai.response.time_to_first_chunk` on streams, and `error.type` on
  failure. Tool spans add `gen_ai.tool.type`, `gen_ai.tool.description`,
  `gen_ai.tool.call.id` and, with `captureContent`,
  `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`. The content
  attributes use the conventions' message format; galdor adds the properties
  it needs to rebuild a request exactly (signatures, cache markers), so replay
  works from them. Reasoning is recorded only with `captureReasoning`, both
  in `gen_ai.output.messages` and, for the earlier assistant turns a request
  sends back, in `gen_ai.input.messages`; `captureReasoning` without
  `captureContent` records only the response's reasoning. Replay matches
  requests without their reasoning parts, so runs recorded without
  `captureReasoning` replay too. `galdor.tool.input_size_bytes`
  now counts UTF-8 bytes. A stream its consumer abandons ends its span when the
  run's signal aborts, with `error.type` `canceled`. The old span-name and
  attribute constants remain, marked deprecated, for code that reads older
  runs.
- **`@galdor/provider-anthropic`: reasoning follows the model.** Claude 4.6 and
  later, and model IDs the adapter doesn't recognize, now get adaptive
  thinking: `reasoning.effort` is sent as `output_config.effort` and the
  reasoning comes back summarized. Claude Opus, Sonnet and Haiku 5.5 rejected
  the previous `budget_tokens` request with a 400. Haiku 4.5, Opus 4.5 and
  older models keep the thinking budget.
- **`@galdor/provider-anthropic`: structured output and forced tool choice on
  models that reject a forced tool.** Claude Opus and Sonnet 5.5 and later,
  and Fable and Mythos 5.1 and later, answer a forced `tool_choice` with a
  400. On them a JSON-schema `responseFormat` is now sent as
  `output_config.format` (and can be combined with tools and reasoning), and
  `toolChoice: "required"` is sent as `auto`. On those models the structured
  JSON arrives as text, so `generate` leaves the reply's tool calls as they
  are.
- **`@galdor/provider-bedrock`: reasoning and forced tool choice follow the
  model, as in `@galdor/provider-anthropic`.** Claude 4.6 and later on Bedrock
  now get adaptive thinking through `additionalModelRequestFields`
  (`thinking` and `output_config.effort`) instead of a thinking budget, which
  Claude 4.7 and later reject. Other model IDs keep `reasoning_config`. On
  Claude Opus and Sonnet 5.5 and later, and Fable and Mythos 5.1 and later,
  `toolChoice: "required"` is sent as `auto`.
- **`@galdor/provider-google`: `reasoning.effort` is sent as `thinkingLevel`**,
  the thinking control for Gemini 3 and later, which have no other way to set
  the depth. `reasoning.budget` still maps to `thinkingBudget` when no effort
  is set.
- **The dashboard's step view collects model and tool calls at any depth under
  a node**, marks streamed calls, and shows content it cannot decode as is.
- **Toolchain: Bun 1.4.5.** The repository is pinned to Bun 1.4.5; CI runs
  every check on Bun 1.4.5 and 1.3.14. `engines.bun` stays `>= 1.3.0`.
- **Docs and examples no longer use retired models.** The Gemini docs use
  `gemini-3.8-flash` and `gemini-3.5-flash-lite`; the OpenAI docs use
  `gpt-4.1-mini`.

- **`@galdor/mcp` speaks MCP 2026-07-28 by default.** `ProtocolVersion` is
  now `"2026-07-28"` and `supportedProtocolVersions` lists every revision,
  newest first; requests carry `_meta` unless `initialize` fell back to the
  handshake with an older server. A call to a tool the server does not have is
  answered with `-32602` instead of `-32601`. `ClientInfo` and `ServerInfo`
  are aliases of the new `Implementation` type, which adds `title`,
  `description`, `websiteUrl` and `icons`. The Streamable HTTP server no
  longer rejects two in-flight requests with the same id with 409: both are
  served.
- **`@galdor/mcp`: a tool reply that is JSON stays JSON.** A tool from
  `Client.asRegistry` returned its reply as `{ text: "..." }`, even when the
  text was a JSON object, as galdor's own server sends it. It now returns the
  tool's structured content when there is any, the text parsed when it is one
  JSON object or array, and any other text still wrapped. A reply marked
  `isError` is thrown as a `ToolCallError`.
- **`@galdor/a2a` speaks A2A 1.0.** `PROTOCOL_VERSION` is `"1.0"`, and states
  and roles take the 1.0 values (`TaskState.Completed` is
  `"TASK_STATE_COMPLETED"`, `Role.User` is `"ROLE_USER"`). The agent assigns
  the ids of new tasks: an unknown `taskId` gets `-32001`, a message to a
  finished task `-32004`, and another context id than its task's `-32602`;
  `-32002` now means a task that cannot be canceled. A handler that throws
  fails its task instead of breaking the response, and the handler receives a
  third argument, its `RunContext`. The client speaks only 1.0, so upgrade
  servers first: the server still answers `tasks/send` and `tasks/get` in the
  earlier format and serves the card at `/.well-known/agent.json`.
- **`@galdor/memory-okf` implements OKF v0.3.** Bundles are read, written and
  validated by the v0.3 rules:
  - Frontmatter is parsed as YAML, so nested mappings and lists are read, and
    a block that does not parse or repeats a key is reported instead of
    half-read.
  - A `.md` file without frontmatter or without `type` is not a concept: it is
    listed in `bundle.skipped`. Other files are listed in `bundle.assets`,
    dot-paths are ignored, and symbolic links out of the bundle root are not
    followed.
  - Links and path fields resolve from the file's directory unless they start
    with `/`; path fields that name a concept (`resource`,
    `sources[].resource`, `computation`, `executor.resource`,
    `attester.resource`, `superseded_by`) are graph edges. Bundles that declare
    `okf_version` 0.2 or earlier, or none, also resolve bare path fields from
    the root.
  - A scalar `tags` value is one tag. `MetaTags` and `MetaOutlinks` are joined
    with `ListSep` (a newline); split them with `splitList`.
  - `since` and `until` compare instants on `generated.at` (or a legacy
    `timestamp`) and reject a bound that is not a timestamp.
  - `Problem.where` is the file path (`metrics/mrr.md`), not the concept id. A
    missing `type` or frontmatter block is a warning, since the file is not a
    concept.
  - `marshal` returns `undefined` for a document without a type.
- `collectStream` keeps the terminal event's content as the provider ordered
  it when the reply has provider tool parts or cited text. Other replies are
  assembled as before.
- `@galdor/provider-google`: synthesized function call IDs now encode the
  call's position among the reply's parts, so `generate` and `stream` give the
  same IDs for the same reply.
- `@galdor/providerset`: `deepseek` now builds `@galdor/provider-deepseek`
  instead of the OpenAI-compatible adapter. What changes for apps that already
  use it:
  - Thinking is off unless `request.reasoning` enables it. Before, no thinking
    switch was sent, so DeepSeek's default (on) applied.
  - A JSON schema response format is sent as JSON object output with the
    schema in a system message, the form DeepSeek documents.
  - The default endpoint is `https://api.deepseek.com`. A `baseURL` ending in
    `/v1` keeps working.
  - Web search and URL reading are available as provider tools.
### Deprecated

- **`@galdor/mcp`: the HTTP+SSE transport** (`SSETransport`,
  `SSEClientTransport`), deprecated by the specification. It remains for peers
  that speak nothing newer.
- **`@galdor/a2a`: the pre-1.0 names.** `TaskMessage` (use `Message`),
  `Task.sessionId` and the `sessionId` send option (use `contextId`),
  `Part.type` (use `partKind`), `AgentCard.url` (use `supportedInterfaces`),
  `ERR_INVALID_TASK_STATE`, `METHOD_TASKS_SEND`, `METHOD_TASKS_GET`,
  `TasksSendParams` and `TasksGetParams`.
- **`@galdor/memory-okf`: the `Document` forms.** `bundle.concepts` (use
  `bundle.all` or `bundle.documents()`), `bundle.concept` (use
  `bundle.lookup`), `marshal` (use `marshalConcept`), `MetaTimestamp` (use
  `MetaGeneratedAt`), `parseCitations` (use `parseLegacyCitations`),
  `SUPPORTED_MAJOR` (use `SpecVersion`), and the frontmatter helpers
  `splitFrontmatter`, `parseFrontmatter`, `asString` and `asList`.

### Fixed

- **LLM judges work on models that think before they answer.** The eval and
  guardrail LLM judges capped the judge's output at 32 and 16 tokens. Models
  that reason by default spend those tokens thinking, so the reply came back
  empty: every eval case scored 0, and every guarded message was blocked. The
  default cap is now 2048 for both. A judge that still runs out of tokens
  before it gives its verdict, with or without some text first, is reported as
  such, naming `maxTokens`: a scorer error in eval, and `GuardEvalError` in
  guardrail, not a block. A verdict on a line the judge finished before the
  cut still counts; a verdict word in the sentence the cut stopped does not.
  The judge sees the reply's text without its provider tool parts and
  citations, which a judge provider refuses in a user turn.
- **`@galdor/core/eval`: `llmJudge` reads a score given after an
  explanation.** Some models explain their verdict before they give the score,
  despite the instruction to reply with the number alone. When the
  explanation quoted other numbers ("v5.8.0", "10:15"), the reply did not
  parse and the case scored 0. When the last line of the reply holds only a
  score ("92", "Score: 92", "92/100", "**Score:** 92"), that score is now
  used.
- **`@galdor/core/eval`: `llmJudge` no longer takes a quoted percentage as the
  score.** Any "N%" in the reply counted as the score, so a judge that wrote
  "memory at 96% ... Score: 85" scored 0.96. A percentage now counts only after
  a score label ("Score: 85%") or on a last line of its own, so that reply
  scores 0.85. A reply whose score cannot be told apart from the numbers it
  quotes fails to parse instead of passing with the wrong score.
- **`@galdor/core/guardrail`: `llmJudge` reads a verdict given after an
  explanation.** A judge that explained itself before answering, with a
  negation in the explanation ("it doesn't reveal a card number ... ALLOW"),
  failed closed and blocked an allowed message. When the last line of the
  reply holds only the verdict ("ALLOW", "Verdict: BLOCK", "**Verdict:**
  ALLOW"), that verdict is now used. Any other reply is read as before, and a negated allow still fails
  closed.
- **`@galdor/provider-anthropic`: thinking blocks survive the round trip.** A
  signed thinking block with empty text — what current Claude models return
  by default, including when they think without being asked — was dropped
  from the response, so the next turn of a tool loop went out without it, and
  failed. In streams, several thinking blocks in one turn were merged into one
  part, which the API rejects on the next turn, and `redacted_thinking` blocks
  were lost. Each block now stays a separate part with its own signature.
- **`@galdor/provider-bedrock`: reasoning blocks survive the round trip.** A
  signed reasoning block with empty text was dropped, several streamed blocks
  were merged into one, and encrypted (redacted) reasoning was lost. Each
  block now stays a separate part with its own signature, and redacted
  reasoning is kept and sent back.
- **`@galdor/core/agent`: `forceToolUse` lets the model answer.** It forced
  a tool call on every model turn, not only the first: the agent called tools
  until `maxIterations` and ended without an answer. The first model turn
  after each user message is forced; once a tool result follows it, the
  choice is `auto`. `@galdor/temporalagent` does the same.
- **`@galdor/provider-openai`: `generate` on Chat Completions takes a
  reply that calls tools.** OpenAI sends such a reply with `content: null`,
  which the adapter tried to read as a list, so every non-streamed tool call
  turn failed with `content is not iterable`. A null `finish_reason` is read
  as `end_turn`.
- **Aborting a run stops a streaming reply.** A provider request's abort
  signal was let go once the response headers arrived, so aborting the run
  during a long streamed reply left the body downloading until the provider
  finished. The signal now covers the whole response.
- **The dashboard's step view shows streamed model calls.** It listed only
  `generate` calls.
- **`@galdor/provider-google`: tools and structured output work with
  zod-derived schemas.** The JSON Schema `z.toJSONSchema` produces carries
  `$schema` and `additionalProperties`, which Gemini's `parameters` and
  `responseSchema` fields reject, so a tool built with `defineTool` or a
  JSON-schema `responseFormat` from zod failed with a 400. Schemas are now sent as
  `parametersJsonSchema` and `responseJsonSchema`, which take JSON Schema as is.
- **`@galdor/provider-google`: a turn that calls tools reports `tool_use`.**
  Gemini ends it with `STOP`, which was reported as `end_turn`.
- **`collectStream` keeps `redacted_thinking` parts** from the terminal event,
  as it already did for thinking parts.
- **`@galdor/provider-openai`: a bad API key is reported as an `AuthError`
  again.** OpenAI answers an invalid key with HTTP 401 and a body whose type is
  the generic `invalid_request_error` (code `invalid_api_key`). The body type
  overrode the status, so the error read as an invalid request. The error code
  is now checked before the type, and a generic body type no longer downgrades
  a 401, 403 or 429.
- **Docs: resuming with an edited state.** The human-in-the-loop and graph
  guides passed `overrideState` a function; it takes the state to continue
  with.
- **`@galdor/cli`: the compiled binary opens trace stores.** A binary built
  with `bun build --compile` did not include the `bun:sqlite` driver, so every
  command that reads a store (`scry`, `ui`, `weave`, `doctor`) failed with
  ``Cannot find module './driver.bun'``.
- **`@galdor/cli`: `galdor version` reports the release.** It printed
  `0.0.0`.
- **The `okf-rag` example runs on Node.** It used `import.meta.dir`, which only
  Bun defines; it now uses `import.meta.dirname`.
- **`@galdor/mcp`: aborting a call over Streamable HTTP no longer leaves an
  unhandled promise rejection.**
- **`@galdor/memory-okf`: unterminated frontmatter is no longer read as
  body.** A file whose `---` block never closes is reported (`E002`) and
  skipped instead of loading as a concept.

## [0.6.0] - 2026-09-29

### Added

- **`@galdor/core/guardrail`: input/output guardrails.** Named policy checks
  that vet messages around the model call. A guard vetoes a message by
  throwing; the run fails with a `BlockError` carrying the guard's name, its
  `kind` and the original error on `cause`.
  - `defineInputGuard` / `defineOutputGuard` build deterministic guards
    (regex, denylist, schema checks) from a plain function.
  - `llmJudge` is an LLM-as-judge guard that makes its own model call to vote
    `ALLOW` / `BLOCK`. It sees the message's content plus a rendering of its
    tool calls — never the model's reasoning — skips the model call when
    there is nothing to judge, reads replies negation-aware ("Not allowed",
    "isn't allowed" or "nothing allowed" never count as an allow) and fails
    closed on anything ambiguous (`JudgeBlockedError`).
  - A guard that cannot evaluate a message (the judge's provider failed)
    still fails the run, but with `GuardEvalError`, so outages are not
    counted as policy blocks. `isBlocked`, `isEvalFailed` and
    `findBlockError` look through the `cause` chain, so they work on the
    error a graph run throws.
- **Agents take guards through config.** ReAct and Plan-and-Execute accept
  `inputGuards` / `outputGuards`. ReAct checks each user message once before
  it first reaches the model — including messages appended to a carried-over
  `State` between invocations, tracked by `State.inputGuarded` and
  `State.inputGuardedDigest`; a history trimmed, reordered or rewritten
  between invocations is detected and its user messages are vetted again —
  and every assistant message. Plan-and-Execute checks the request before the planner,
  every executor assistant turn and the final answer.
- **`ToolCall.signature` / `ToolCallDelta.signature`.** An opaque token some
  providers attach to a tool call and require back with its result.
  `@galdor/provider-google` fills it from Gemini's `thoughtSignature` and
  sends it back on the same `functionCall` part when the history is replayed;
  without it Gemini 3 rejects the next request
  (`400 Function call is missing a thought_signature`), so a thread that used
  a tool once could not continue. `collectStream` and replay keep it.
  Persist it with the call if you store conversations.
- **`@galdor/provider-openai`: `Config.name`.** Names the party behind an
  OpenAI-compatible `baseURL` (for example `"openrouter"`). It is returned by
  `name()` and carried as `provider` on every `APIError`, and so on trace
  attributes. Defaults to `"openai"`.
- **`@galdor/mcp`: `SSEClientTransport` accepts `{ fetch }`.** The same
  function opens the event stream and POSTs every frame, so an
  `Authorization` header it adds reaches both.
- **`@galdor/core/graph`: `RunOptions.values`.** Seeds `ctx.values` for every
  node of a run, so a node that drives a nested runnable can pass its own
  values down. `@galdor/core/agent` `run` takes an optional `ctx` for the
  same purpose.

### Fixed

- **`@galdor/mcp`: Streamable HTTP replies framed as SSE.** The reply is
  recognised as an event stream even when it does not open with `data:` —
  most servers put an `event: message` line first — and successive `data:`
  lines of one event are joined with a newline. Every event of the reply now
  reaches the client: a server that sends a notification ahead of the reply
  no longer leaves the call waiting out its full deadline for a reply that
  had already arrived.
- **`@galdor/mcp`: `SSEClientTransport`.**
  - When the server ends the stream (a restart, a proxy dropping an idle
    connection), the transport closes: `receive` returns `null` and pending
    calls fail at once instead of waiting out their deadline. A last event
    not followed by a blank line is still delivered.
  - A server that answers a POST with the JSON-RPC reply in the body is
    accepted; the call used to wait for a reply that had already arrived.
  - A server that refuses the stream (`401`) fails `send` with the status and
    body instead of a generic error, on every runtime: the stream is always
    read with `fetch`, never with a native `EventSource`, which hid the
    status and could reconnect silently into a new session.
  - The stream opens on first use, not in the constructor. A relative
    endpoint announced by the server resolves against the stream URL, and an
    empty `endpoint` event is ignored instead of sending POSTs to the stream
    URL. A failed stream with no pending `send` no longer raises an
    unhandled rejection, and `send` honours its `AbortSignal` while waiting
    for the endpoint.
- **`@galdor/provider-anthropic`: whitespace-only text is treated as blank.**
  Text parts, system messages and tool results made only of whitespace are
  left out like empty ones, and a user message with nothing else is reported
  locally as `InvalidRequestError`. Text with content is still sent verbatim.
- **`@galdor/provider-anthropic`: CRLF streams and an unterminated last
  frame.** Frames were split on `\n\n` only, and whatever followed the last
  blank line was discarded, so a stream re-emitted with `\r\n` line endings
  (by a proxy or gateway) read as an empty answer with no error, and a
  closing `message_delta` without a trailing blank line lost the stop reason
  and usage.
- **Plan-and-Execute: guards and provider calls of each step see the run's
  context.** The executor received only the cancellation signal, so an
  executor turn ran with an empty `runId` and none of the run's `values`,
  unlike the planner input and the final answer.
- **`@galdor/provider-anthropic`: no empty text blocks.** Blank text parts,
  blank system messages and the empty result of a tool that returns nothing
  are left out; the API used to reject the whole turn with
  `messages.N.content.0.text.text: Field required`, which an assistant turn
  with tool calls and no prose produced. A message with nothing to send is
  reported locally as `InvalidRequestError`.
- **`@galdor/provider-openai`: the token cap goes as `max_completion_tokens`
  to OpenAI itself.** OpenAI's newer models reject `max_tokens`. Requests to
  `https://api.openai.com/` send `max_completion_tokens`; every other
  `baseURL` keeps `max_tokens`.
- **`@galdor/provider-openai`: gateway error causes are kept.** An error's
  `error.metadata` (where OpenRouter puts the upstream provider and its raw
  response) is appended to the message, a body that is not an error envelope
  is kept (truncated) instead of a bare `HTTP 502`, and a numeric
  `error.code` no longer loses the message or the classification.
- **Anthropic, Google and OpenAI providers: a 2xx that is not a stream is an
  error.** A plain JSON reply, an error envelope or an HTML page answered to a
  streaming request used to read as an empty answer. The stream now fails
  with the start of the body in the message.

### Changed

- **Breaking — `@galdor/mcp`: `SSEClientTransport` takes the stream URL as
  given.** It used to append `/sse` to a base URL, which made a server whose
  stream lives at another path unreachable and broke URLs carrying a query
  string (`?key=abc` became `?key=abc/sse`). Pass the full stream URL now:
  `new SSEClientTransport("https://host/sse")` where you used to write
  `new SSEClientTransport("https://host")`. A URL that is not absolute
  `http`/`https` with a host throws at construction.
- **`@galdor/providerset`: an OpenAI-compatible alias reports its own name.**
  `groq`, `together`, `mistral`, `minimax`, `deepseek`, `vllm` and `ollama`
  set the OpenAI adapter's `name` to the alias, so `name()`, error messages
  and trace attributes read `groq` instead of `openai`. Code that compared
  `name()` against `"openai"` for these aliases must compare against the
  alias.
- `@galdor/core/replay`: the prompt fingerprint includes a tool call's
  `signature`. Recordings made before this release carry no signatures, so
  their fingerprints are unchanged.
- `@galdor/core/eval` `llmJudge` shares its judge call with the guardrail
  judge. API and scoring are unchanged; the misconfiguration messages now
  read `llm_judge: judge provider is nil` / `llm_judge: judge model is empty`.
- A Plan-and-Execute step failure keeps what the executor threw on `cause`.

## [0.5.0] - 2026-07-21

### Added

- **`@galdor/memory-okf`: complete OKF v0.1 implementation**, audited section
  by section against the official `SPEC.md` — no longer just ingest + search:
  - `loadBundle`/`loadBundleFiles` return a `Bundle` carrying everything beyond
    the concepts: per-directory `index.md` progressive disclosure (with
    `indexFor`/`synthesizeIndex`), `log.md` change history parsed into
    date-grouped entries with their conventional kind markers, numbered
    citations (`bundle.citations`/`parseCitations`) and the declared
    `okf_version`.
  - The link graph: `outlinks`/`inlinks`/`neighborhood`, plus `GraphExpander` —
    a `Store` decorator that appends a hit's graph neighbors to retrieval
    results with decayed scores.
  - Hierarchy navigation: `children`/`dirs`/`parent`/`concept`, and a second
    ReAct tool, `okf_browse` (`newBrowseTool`), so an agent can explore a
    bundle before searching it.
  - Producer side: `marshal` and `writeBundle` render concepts and whole
    bundles back to disk. Producer-defined frontmatter keys are preserved
    under the `fm.` metadata prefix and written back, so round-tripping keeps
    unknown fields.
  - `bundle.validate()`/`hasErrors`: the strict conformance counterpart to the
    permissive loader — frontmatter presence, required `type`, reserved-file
    structure, timestamps, broken links and spec-version checks, each reported
    as an error or warning.
  - New retrieval filters: `FilterSince`/`FilterUntil` (ISO-8601 timestamp
    post-filters), `MetaSection` (restrict to `# Schema`/`# Examples`/
    `# Citations` chunks), and the `resource` URI folded into the indexed text.
- **`@galdor/core/memory`: native BM25 lexical store.** `Bm25Store`, an
  in-memory inverted index (Okapi BM25, Lucene-style IDF) behind a code-aware
  tokenizer that indexes a compound identifier whole AND by its parts —
  `customer_id` matches queries for `customer_id`, `customer` or `id`, and the
  concept carrying the literal identifier outranks one that merely mentions
  the parts. Exact metadata filters, `delete`, idempotent re-ingestion by
  stable chunk id.

### Changed

- `@galdor/memory-okf` now wraps `Bm25Store` instead of the SQLite/FTS5 store:
  the lexical path is dependency-lighter (the package no longer depends on
  `@galdor/memory-sqlite`), scores are standard BM25 values, and compound
  identifiers rank exactly. The SQLite store is unchanged and remains the
  vector/hybrid backend.

## [0.4.1] - 2026-07-20

### Added

- **User documentation** under [`docs/`](docs/): a quickstart whose every snippet
  is a complete runnable file, concept guides covering all of `@galdor/core`
  (provider, tool, graph, agent, schema, structured output, memory, embedder,
  spellbook, council, observability, testing, replay, eval), and four end-to-end
  patterns (RAG, multi-agent, human-in-the-loop, streaming). Every package README
  now links to it.

### Fixed

- **README**: the getting-started section told readers to clone and build from
  source, with an unfilled `<repo-url>` placeholder, even though the packages
  have been on npm since v0.4.0. It now leads with `bun add`.
- **README**: the runtime-support section claimed the SQLite span store and the
  dashboard require Bun. Neither has since the driver split — the store selects
  `bun:sqlite` or `node:sqlite` at load time and the dashboard serves over
  `Bun.serve` or `node:http`. Only `bun build --compile` is Bun-only.
- **CHANGELOG**: the v0.4.0 release never closed its `[Unreleased]` section, so
  the OKF and hybrid-retrieval entries below were left unversioned. They are now
  filed under `[0.4.0]`.

## [0.4.0] - 2026-07-15

### Added

- **Hybrid retrieval via Reciprocal Rank Fusion** (`HybridRetriever` in
  `@galdor/core/memory`): fuses any number of retrieval sources (e.g. a lexical
  BM25 store and a dense vector retriever) with RRF (k=60), reusing the existing
  `Store`, `Retriever` and `Embedder` unchanged. A new `Searcher` interface (the
  read half of `Store`) is what sources satisfy. RRF ranks rather than scores, so
  no cross-source score normalization is needed. Additive, no new dependencies.
- **OKF knowledge backend** (`@galdor/memory-okf`): a `Store` over Open Knowledge
  Format bundles (markdown + YAML frontmatter in a git tree). Loads a bundle,
  chunks concept-first (folding title/description/tags into the indexed text),
  and retrieves via BM25 by wrapping the SQLite/FTS5 store. Ships `newSearchTool`
  for ReAct agents. Tag-membership filtering (reserved `FilterTag` key) and
  link-graph outlinks are handled inside the package without changing the core
  `Query` contract. The frontmatter parser is dependency-free.
- **`packages/examples/okf-rag.ts`**: end-to-end RAG over an OKF bundle with
  `--mode bm25` and `--mode hybrid`, composing the OKF store's BM25 with a dense
  retriever under `HybridRetriever`.

## [0.3.1] - 2026-07-02

### Added

- A README for every publishable `@galdor/*` package, so each carries usage docs
  on its npm page.
- `scripts/publish.ts` (`bun run publish:all`): publishes the packed tarballs to
  npm in dependency order with public access; dry run by default, and idempotent
  (skips versions already on the registry).

## [0.3.0] - 2026-07-02

### Added

- Capabilities pre-flight (`validateRequest`) wired into every provider adapter's
  `generate`/`stream`, so unsupported features surface as an error instead of
  being silently dropped (e.g. bedrock `responseFormat`, google `cacheControl`).
- CLI: full `doctor` checklist, `weave --format svg|json`/`-o`/`--check`, `mcp`
  with `--http` + builtin guarded tools + `ls`/`call`, `spellbook diff`/`render
  --data`, and YAML (`version: 1`) configs for `cast`/`council`/`trial`.
- Eval reporting module (`printSummary`/`writeJSON`) exported from `@galdor/core`
  for CI pipelines.
- Dashboard: Host-header allowlist (DNS-rebinding guard), body/node caps on
  `POST /api/graph/svg`, `?limit`, incremental-cursor SSE with heartbeat and
  `?interval`, 404s for unknown runs/spans, and a `?run=` graph selector.
- Optional logger for background WAL-checkpoint failures.

### Changed

- Local request-build errors (empty model, bad image MIME, unknown role) are now
  typed as invalid-request errors across all four adapters.
- `parseTimeoutMs` accepts Go-style durations (`2m`, `1h`, `1h30m`) and errors on
  invalid values instead of silently defaulting.
- CLI exit-code parity (DB-open failures exit 70); `tail --interval` takes a
  duration.
- Provider resolution in `cast`/`council`/`trial` goes through
  `@galdor/providerset`, so every native adapter and OpenAI-compatible alias is
  reachable.

### Fixed

- Anthropic streaming: `input_tokens` from `message_delta` are accumulated, and
  empty/unknown stop reasons pass through instead of being coerced to `end_turn`.
- Bedrock embedder: retries throttling/5xx with backoff and rejects unknown model
  families at construction.
- MCP: bounded incoming frame queues, stdio flushes a final unterminated line,
  and an empty tool name responds `-32601`.
- `AbortSignal` is wired through the s3vectors backend; s3vectors index-name
  validation matches the reference rules.

## [0.2.0] - 2026-06-30

### Added

- Core framework: schema, provider, tool, graph, agent, store, observability,
  eval, replay, memory, embedder, council, and spellbook.
- Provider adapters for Anthropic, OpenAI, Google, and Amazon Bedrock.
- Memory backends: SQLite, Qdrant, pgvector, and S3 Vectors.
- Model Context Protocol (MCP) client and server, and Agent-to-Agent (A2A)
  transport.
- Embedded OpenTelemetry observability dashboard with a timeline, span tree,
  span detail, step-by-step view, and graph topology, plus a light/dark theme.
- Command-line tool (`galdor`) for inspecting traces and serving the dashboard.
- Runs on both Bun and Node with full parity.
