/**
 * Anthropic server tools: web search, web fetch and code execution, which the
 * Messages API runs itself.
 *
 * The request side turns galdor {@link ProviderTool} declarations into server
 * tool declarations and names the code execution container a conversation last
 * used. The response side decodes `server_tool_use` blocks, server tool result
 * blocks and cited text into provider tool parts and {@link Grounding}, keeping
 * each block as the API sent it, so the next request can send it back
 * unchanged.
 */

import { InvalidRequestError, UnsupportedError } from "@galdor/core/provider";
import {
  type Citation,
  type ContentPart,
  type Grounding,
  type JSONValue,
  type Message,
  type ProviderTool,
  type ProviderToolContent,
  ProviderToolKind,
  providerToolCallPart,
  providerToolResultPart,
  type Source,
  textPart,
} from "@galdor/core/schema";
import type { WireBlock } from "./convert.ts";

/** The adapter's name, recorded as the provider of the parts it produces. */
export const PROVIDER_NAME = "anthropic";

/** A JSON object as the wire carries it. */
type JSONObject = { [key: string]: JSONValue };

/** A wire block, read loosely: server tool blocks carry fields no type names. */
type Wire = { [key: string]: unknown };

/**
 * The declarations sent for a provider tool given by kind alone. Each is the
 * tool version that every model taking the tool accepts, on every platform that
 * offers it, without a beta header; it is called directly rather than from code
 * execution. Newer versions (dynamic filtering, response inclusion) are chosen
 * with {@link ProviderTool.native}.
 */
const DEFAULT_SERVER_TOOLS: Record<ProviderToolKind, JSONObject> = {
  [ProviderToolKind.WebSearch]: { type: "web_search_20250305", name: "web_search" },
  [ProviderToolKind.WebFetch]: { type: "web_fetch_20250910", name: "web_fetch" },
  [ProviderToolKind.CodeExecution]: { type: "code_execution_20250825", name: "code_execution" },
};

/**
 * The kind of tool behind each name a `server_tool_use` block can carry. Code
 * execution runs as two sub-tools.
 */
const SERVER_TOOL_KINDS: Record<string, ProviderToolKind> = {
  web_search: ProviderToolKind.WebSearch,
  web_fetch: ProviderToolKind.WebFetch,
  code_execution: ProviderToolKind.CodeExecution,
  bash_code_execution: ProviderToolKind.CodeExecution,
  text_editor_code_execution: ProviderToolKind.CodeExecution,
};

/** Report whether a value is a JSON object (not an array, not null). */
function isObject(v: unknown): v is Wire {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Read a string field of a wire object, or `""` when it is absent or not a string. */
function str(obj: Wire, key: string): string {
  const v = obj[key];
  return typeof v === "string" ? v : "";
}

/**
 * Translate the request's provider tools into server tool declarations.
 *
 * @param tools - The request's provider tools.
 * @returns The declarations to append to `tools`, and the kind of each declared
 * tool by name, which tells the kind of the calls the reply holds.
 * @throws {InvalidRequestError} When a tool has no kind, or its `native` is not
 * a JSON object with a `type`.
 * @throws {UnsupportedError} When a kind has no Anthropic server tool and no
 * `native` declaration is given.
 */
export function serverTools(tools: ProviderTool[] | undefined): { declared: JSONObject[]; kinds: Map<string, ProviderToolKind> } {
  const declared: JSONObject[] = [];
  const kinds = new Map<string, ProviderToolKind>();
  for (const t of tools ?? []) {
    if (!t.kind) {
      throw new InvalidRequestError({
        kind: "invalid_request",
        provider: PROVIDER_NAME,
        statusCode: 0,
        message: "anthropic: provider tool without a kind",
      });
    }
    let decl: unknown = t.native;
    if (decl === undefined) {
      decl = DEFAULT_SERVER_TOOLS[t.kind];
      if (decl === undefined) {
        throw new UnsupportedError({
          kind: "unsupported",
          provider: PROVIDER_NAME,
          statusCode: 0,
          message: `anthropic: anthropic has no ${JSON.stringify(t.kind)} server tool; declare it with ProviderTool.native`,
        });
      }
    }
    if (!isObject(decl) || str(decl, "type") === "") {
      throw new InvalidRequestError({
        kind: "invalid_request",
        provider: PROVIDER_NAME,
        statusCode: 0,
        message: `anthropic: provider tool ${JSON.stringify(t.kind)}: native must be a JSON object with a type`,
      });
    }
    kinds.set(str(decl, "name"), t.kind);
    declared.push(decl as JSONObject);
  }
  return { declared, kinds };
}

/** The kind of the server tool named `name`: as declared, else as the API names its tools. */
function kindOf(name: string, declared: Map<string, ProviderToolKind>): ProviderToolKind | undefined {
  return declared.get(name) ?? SERVER_TOOL_KINDS[name];
}

/**
 * Report whether a block type is a server tool's result: `web_search_tool_result`,
 * `bash_code_execution_tool_result` and the like. A client tool's `tool_result`
 * and the MCP connector's blocks, which this adapter does not request, are not.
 */
export function isServerToolResult(type: string): boolean {
  return type.endsWith("_tool_result") && type !== "tool_result" && type !== "mcp_tool_result";
}

/**
 * Turns response blocks into content parts. It remembers each server tool call
 * so the result that follows gets its kind and name.
 */
export class ContentDecoder {
  readonly #declared: Map<string, ProviderToolKind>;
  readonly #container: string;
  /** Server tool call id to tool name. */
  readonly #calls = new Map<string, string>();

  /**
   * @param declared - The request's server tools by name, from {@link serverTools}.
   * @param container - The code execution container the response used, or `""`.
   */
  constructor(declared: Map<string, ProviderToolKind> | undefined, container: string) {
    this.#declared = declared ?? new Map();
    this.#container = container;
  }

  /**
   * Decode a cited text block, a `server_tool_use` block or a server tool
   * result block.
   *
   * @param b - The block as the API sent it.
   * @returns The part, or `undefined` for any other block, which the caller handles itself.
   */
  part(b: Wire): ContentPart | undefined {
    const type = str(b, "type");
    if (type === "text" && b.citations !== undefined && b.citations !== null) {
      return { ...textPart(str(b, "text")), grounding: groundingFromWire(b.citations as JSONValue) };
    }
    if (type === "server_tool_use") {
      const id = str(b, "id");
      const name = str(b, "name");
      this.#calls.set(id, name);
      const c: ProviderToolContent = { id, name, input: (b.input ?? {}) as JSONValue, provider: PROVIDER_NAME, raw: b as JSONValue };
      const kind = kindOf(name, this.#declared);
      if (kind) c.kind = kind;
      if (kind === ProviderToolKind.CodeExecution && this.#container !== "") c.container = this.#container;
      return providerToolCallPart(c);
    }
    if (isServerToolResult(type)) {
      const id = str(b, "tool_use_id");
      // A result whose call came in an earlier response (a turn resumed after
      // client tool results starts with one) is named after its block type.
      const name = this.#calls.get(id) || type.slice(0, -"_tool_result".length);
      const c: ProviderToolContent = { id, name, provider: PROVIDER_NAME, raw: b as JSONValue };
      const kind = kindOf(name, this.#declared);
      if (kind) c.kind = kind;
      resultFromWire(b, c);
      if (kind === ProviderToolKind.CodeExecution && this.#container !== "") c.container = this.#container;
      return providerToolResultPart(c);
    }
    return undefined;
  }
}

/** Read the sources, output or error code of a server tool result block into `c`. */
function resultFromWire(block: Wire, c: ProviderToolContent): void {
  const content = block.content;
  // web_search_tool_result: a list of results.
  if (Array.isArray(content)) {
    const sources: Source[] = [];
    for (const r of content) {
      if (!isObject(r)) continue;
      const url = str(r, "url");
      if (url === "") continue;
      const title = str(r, "title");
      sources.push(title !== "" ? { url, title } : { url });
    }
    if (sources.length > 0) c.sources = sources;
    return;
  }
  // Any other result, or an error: one object. Its own content is a fetched
  // document (web fetch) or a list of output files (code execution), so it is
  // read apart.
  if (!isObject(content)) return;
  const errorCode = str(content, "error_code");
  const url = str(content, "url");
  if (errorCode !== "") {
    c.error = errorCode;
  } else if (url !== "") {
    const doc = content.content;
    const title = isObject(doc) ? str(doc, "title") : "";
    c.sources = [title !== "" ? { url, title } : { url }];
  } else {
    c.output = str(content, "stdout") + str(content, "stderr");
  }
}

/**
 * Read a text block's citations. Citations of a web page carry its URL;
 * citations into a fetched document carry the document's title only. Anthropic
 * cites a whole text block, so `start` and `end` stay absent.
 */
function groundingFromWire(raw: JSONValue): Grounding {
  const citations: Citation[] = [];
  if (Array.isArray(raw)) {
    for (const c of raw) {
      if (!isObject(c)) continue;
      const cite: Citation = { url: str(c, "url") };
      const title = str(c, "title") || str(c, "document_title");
      if (title !== "") cite.title = title;
      const citedText = str(c, "cited_text");
      if (citedText !== "") cite.citedText = citedText;
      citations.push(cite);
    }
  }
  return { citations, provider: PROVIDER_NAME, raw };
}

/**
 * The citations a text part goes back with: the ones this adapter decoded, as
 * the API sent them with their encrypted index. Another API's citations are left
 * out.
 */
export function citationsToWire(p: ContentPart): JSONValue | undefined {
  const g = p.grounding;
  if (!g || g.provider !== PROVIDER_NAME || g.raw === undefined || g.raw === null) return undefined;
  return g.raw;
}

/**
 * The block a provider tool part goes back as: a copy of its raw form, when this
 * adapter produced it. Parts another adapter produced are left out (`undefined`):
 * no other API's blocks are valid here. The copy lets a cache marker be set on
 * it without touching the part.
 */
export function providerToolToWire(p: ContentPart): WireBlock | undefined {
  const c = p.providerTool;
  if (!c || c.provider !== PROVIDER_NAME || !isObject(c.raw)) return undefined;
  const type = str(c.raw, "type");
  return type === "" ? undefined : { ...c.raw, type };
}

/**
 * The code execution container the conversation last used, which the next
 * request names to keep its files and state, or `""` when none did.
 */
export function lastContainer(msgs: Message[]): string {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const content = msgs[i]!.content;
    for (let j = content.length - 1; j >= 0; j--) {
      const c = content[j]!.providerTool;
      if (c && c.provider === PROVIDER_NAME && c.container) return c.container;
    }
  }
  return "";
}
