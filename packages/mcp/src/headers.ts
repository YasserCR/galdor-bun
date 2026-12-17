/**
 * mcp/headers — the HTTP header encoding of the Streamable HTTP transport:
 * values that cannot travel as plain ASCII, and the tool arguments a tool's
 * input schema mirrors into `Mcp-Param-{Name}` headers with `x-mcp-header`.
 *
 * Not re-exported from the package entry point.
 */

import { isObject } from "./internal.ts";

/** Header values that cannot travel as plain ASCII are sent as `=?base64?{value}?=`. */
const b64Prefix = "=?base64?";
const b64Suffix = "?=";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function toBase64(s: string): string {
  let bin = "";
  for (const b of utf8Encoder.encode(s)) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Strict standard Base64: padded, no whitespace, no URL alphabet. */
const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function fromBase64(s: string): string {
  if (!base64Pattern.test(s)) throw new Error("mcp: header value is not valid Base64");
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return utf8Decoder.decode(bytes);
}

/** Whether `c` (a UTF-16 code unit) is a printable ASCII character or a tab. */
function printable(c: number): boolean {
  return (c >= 0x20 && c <= 0x7e) || c === 0x09;
}

/** Whether `v` can be a header value as is. */
function headerSafe(v: string): boolean {
  if (v === "") return true;
  const first = v[0];
  const last = v[v.length - 1];
  if (first === " " || first === "\t" || last === " " || last === "\t") return false;
  for (let i = 0; i < v.length; i++) {
    if (!printable(v.charCodeAt(i))) return false;
  }
  return true;
}

/**
 * Returns `v` as an HTTP header value: as is when it is plain printable ASCII
 * without leading or trailing whitespace, otherwise Base64-wrapped. A plain
 * value that looks like the wrapping is wrapped too, so it cannot be mistaken
 * for one.
 */
export function encodeHeaderValue(v: string): string {
  if (headerSafe(v) && !(v.startsWith(b64Prefix) && v.endsWith(b64Suffix))) return v;
  return `${b64Prefix}${toBase64(v)}${b64Suffix}`;
}

/**
 * Reverses {@link encodeHeaderValue}.
 *
 * @throws {Error} When the value is malformed Base64 or has invalid characters.
 */
export function decodeHeaderValue(v: string): string {
  if (v.startsWith(b64Prefix) && v.endsWith(b64Suffix) && v.length >= b64Prefix.length + b64Suffix.length) {
    return fromBase64(v.slice(b64Prefix.length, v.length - b64Suffix.length));
  }
  for (let i = 0; i < v.length; i++) {
    if (!printable(v.charCodeAt(i))) throw new Error("mcp: header value has invalid characters");
  }
  return v;
}

/** The largest integer an `Mcp-Param` header may carry. */
const maxSafeInteger = 2 ** 53 - 1;

/** A tool argument mirrored into an `Mcp-Param-{name}` header. */
export interface ParamHeader {
  /** The header is `Mcp-Param-{name}`. */
  name: string;
  /** Property names from the schema root to the argument. */
  path: string[];
  /** "string", "integer" or "boolean". */
  type: string;
}

/**
 * The header value for `p` in `args`, or undefined when the argument is
 * absent, null or of the wrong type.
 */
export function paramHeaderValue(p: ParamHeader, args: unknown): string | undefined {
  let cur: unknown = args;
  for (const key of p.path) {
    if (!isObject(cur) || !Object.hasOwn(cur, key)) return undefined;
    cur = cur[key];
  }
  if (cur === null || cur === undefined) return undefined;
  switch (p.type) {
    case "string":
      return typeof cur === "string" ? cur : undefined;
    case "boolean":
      return typeof cur === "boolean" ? String(cur) : undefined;
    case "integer":
      if (typeof cur !== "number" || !Number.isInteger(cur) || Math.abs(cur) > maxSafeInteger) return undefined;
      return String(cur);
  }
  return undefined;
}

/** Whether `s` is an HTTP field-name token (RFC 9110). */
function isToken(s: string): boolean {
  if (s === "") return false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    if ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9")) continue;
    if ("!#$%&'*+-.^_`|~".includes(c)) continue;
    return false;
  }
  return true;
}

/** The property names of a schema path made only of `properties/{name}` steps. */
function propertyPath(path: string[]): string[] | undefined {
  if (path.length === 0 || path.length % 2 !== 0) return undefined;
  const props: string[] = [];
  for (let i = 0; i < path.length; i += 2) {
    if (path[i] !== "properties") return undefined;
    props.push(path[i + 1] as string);
  }
  return props;
}

/**
 * Returns the `x-mcp-header` annotations of a tool's input schema.
 *
 * @throws {Error} When any of them is invalid: an empty or non-token name, a
 *   name used twice (ignoring case), a property that is not a string, integer
 *   or boolean, or an annotation that is not reached from the root through
 *   `properties` alone.
 */
export function paramHeaders(schema: unknown): ParamHeader[] {
  if (schema === undefined || schema === null) return [];
  const out: ParamHeader[] = [];
  const seen = new Set<string>();
  // propsMap is true for the value of a `properties` keyword: its keys are
  // property names, not schema keywords.
  const walk = (node: unknown, path: string[], propsMap: boolean): void => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walk(node[i], [...path, String(i)], false);
      return;
    }
    if (!isObject(node)) return;
    if (Object.hasOwn(node, "x-mcp-header") && !propsMap) {
      const props = propertyPath(path);
      if (!props) throw new Error(`x-mcp-header at ${path.join("/")} is not reached through properties alone`);
      const raw = node["x-mcp-header"];
      const name = typeof raw === "string" ? raw : "";
      if (!isToken(name)) throw new Error(`x-mcp-header ${JSON.stringify(name)} is not a valid header name`);
      if (seen.has(name.toLowerCase())) throw new Error(`x-mcp-header ${JSON.stringify(name)} is used twice`);
      seen.add(name.toLowerCase());
      const type = typeof node.type === "string" ? node.type : "";
      if (type !== "string" && type !== "integer" && type !== "boolean") {
        throw new Error(`x-mcp-header ${JSON.stringify(name)} is on a property of type ${JSON.stringify(node.type)}`);
      }
      out.push({ name, path: props, type });
    }
    for (const [k, v] of Object.entries(node)) {
      walk(v, [...path, k], k === "properties" && !propsMap);
    }
  };
  walk(schema, [], false);
  return out;
}
