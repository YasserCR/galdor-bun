# @galdor/agui

Serve a [galdor](https://github.com/YasserCR/galdor-bun) agent to
[AG-UI](https://docs.ag-ui.com) 1.0 front ends, such as CopilotKit, over
server-sent events.

Each POST of a `RunAgentInput` runs the agent once and streams the run back:
text and tool-call arguments as they are generated, server tool results,
frontend tools left for the client with `pendingToolCallIds`, tool approvals as
`interrupt` outcomes answered through `resume`, and token usage on
`RUN_FINISHED`.

**[Documentation](https://github.com/YasserCR/galdor-bun/blob/main/docs/concepts/agui.md)** · [Quickstart](https://github.com/YasserCR/galdor-bun/blob/main/docs/quickstart.md)

## Install

```bash
bun add @galdor/agui   # or: npm install @galdor/agui
```

## Serve an agent

```ts
import { newHandler } from "@galdor/agui";
import { newAnthropic } from "@galdor/provider-anthropic";

const h = newHandler({
  agent: { provider: newAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! }), model: "claude-sonnet-4-5", tools },
  system: ["You help users plan trips."],
});

Bun.serve({ port: 8080, idleTimeout: 0, fetch: h.fetch });
```

Under Node:

```ts
import { createServer } from "node:http";
import { nodeListener } from "@galdor/agui";

createServer(nodeListener(h.fetch)).listen(8080);
```

## License

Apache-2.0
