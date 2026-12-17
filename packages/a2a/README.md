# @galdor/a2a

An [Agent2Agent](https://a2a-protocol.org) (A2A) protocol 1.0 client and server
for [galdor](https://github.com/YasserCR/galdor-bun), over the JSON-RPC
binding. Publish a galdor agent so other agents can call it, or drive a remote
A2A agent as a client.

The server publishes the Agent Card at `/.well-known/agent-card.json` and
answers `SendMessage`, `SendStreamingMessage`, `SubscribeToTask`, `GetTask`,
`ListTasks`, `CancelTask` and `GetExtendedAgentCard`, with streaming over
Server-Sent Events; it still answers the pre-1.0 `tasks/send` and `tasks/get`.
The client has a method per operation, streams as async iterables, and an SSRF
guard (same-host redirects only, bounded bodies, a configurable deadline).
Both sides can carry a W3C trace across the call.

**[Documentation](https://github.com/YasserCR/galdor-bun/blob/main/docs/concepts/a2a.md)** · [Quickstart](https://github.com/YasserCR/galdor-bun/blob/main/docs/quickstart.md)

## Install

```bash
bun add @galdor/a2a   # or: npm install @galdor/a2a
```

## Server

```ts
import { addArtifact, listen, messageText, newServer, setStatus, TaskState, textPart, type AgentCard } from "@galdor/a2a";

const card: AgentCard = {
  name: "greeter",
  description: "Greets people.",
  version: "1.0.0",
  supportedInterfaces: [{ url: "http://localhost:4000", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  capabilities: { streaming: true },
  skills: [{ id: "greet", name: "Greet", description: "Says hello", tags: ["demo"] }],
};

const server = newServer(card, async (task) => {
  const name = messageText(task.history!.at(-1)!);
  addArtifact(task, { name: "greeting", parts: [textPart(`Hello, ${name}!`)] });
  setStatus(task, TaskState.Completed);
});

await listen(server, { port: 4000 }); // Bun.serve under Bun, node:http under Node
// or: Bun.serve({ port: 4000, fetch: server.fetch });
```

## Client

```ts
import { artifactText, Client, userText } from "@galdor/a2a";

const card = await new Client("http://localhost:4000").fetchAgentCard();
const client = Client.fromCard(card);

const task = await client.sendTask(userText("Ada"));
console.log(task.status.state, task.artifacts?.map(artifactText));

for await (const ev of client.sendStreamingMessage({ message: userText("Grace") })) {
  if (ev.artifactUpdate) console.log(artifactText(ev.artifactUpdate.artifact));
}
```

## License

Apache-2.0
