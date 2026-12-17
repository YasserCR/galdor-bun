/**
 * The pre-1.0 wire format, served on `tasks/send` and `tasks/get` so that
 * clients built on the earlier protocol keep working against a server that
 * speaks A2A 1.0.
 *
 * @module
 */

import {
  A2AError,
  decodeBase64,
  isObject,
  type Message,
  normalizeRole,
  normalizeState,
  type Part,
  partKind,
  Role,
  type Task,
  TaskState,
  textPart,
} from "./types.ts";

const LEGACY_STATES: Readonly<Record<string, string>> = {
  [TaskState.Submitted]: "submitted",
  [TaskState.Working]: "working",
  [TaskState.InputRequired]: "input-required",
  [TaskState.AuthRequired]: "input-required",
  [TaskState.Completed]: "completed",
  [TaskState.Failed]: "failed",
  [TaskState.Rejected]: "failed",
  [TaskState.Canceled]: "canceled",
};

/** Shapes a task in the pre-1.0 wire format. */
export function toLegacyTask(t: Task): Record<string, unknown> {
  const status: Record<string, unknown> = { state: LEGACY_STATES[normalizeState(t.status.state)] ?? "unknown" };
  if (t.status.message !== undefined) status.message = toLegacyMessage(t.status.message);
  if (t.status.timestamp) status.timestamp = t.status.timestamp;
  const out: Record<string, unknown> = { id: t.id };
  if (t.contextId) out.sessionId = t.contextId;
  out.status = status;
  if (t.history !== undefined && t.history.length > 0) out.history = t.history.map(toLegacyMessage);
  if (t.artifacts !== undefined && t.artifacts.length > 0) {
    out.artifacts = t.artifacts.map((a) => {
      const la: Record<string, unknown> = {};
      if (a.name) la.name = a.name;
      if (a.description) la.description = a.description;
      la.parts = toLegacyParts(a.parts);
      if (a.metadata !== undefined && Object.keys(a.metadata).length > 0) la.metadata = a.metadata;
      return la;
    });
  }
  if (t.metadata !== undefined && Object.keys(t.metadata).length > 0) out.metadata = t.metadata;
  return out;
}

function toLegacyMessage(m: Message): Record<string, unknown> {
  const out: Record<string, unknown> = {
    role: normalizeRole(m.role) === Role.User ? "user" : "agent",
    parts: toLegacyParts(m.parts),
  };
  if (m.metadata !== undefined && Object.keys(m.metadata).length > 0) out.metadata = m.metadata;
  return out;
}

function toLegacyParts(parts: Part[]): Array<Record<string, unknown>> {
  return (parts ?? []).map((p) => {
    let lp: Record<string, unknown>;
    switch (partKind(p)) {
      case "raw":
        lp = { type: "file", file: legacyFile(p, { bytes: p.raw }) };
        break;
      case "url":
        lp = { type: "file", file: legacyFile(p, { uri: p.url }) };
        break;
      case "data":
        lp = { type: "data", data: p.data };
        break;
      default:
        lp = { type: "text" };
        if (p.text) lp.text = p.text;
    }
    if (p.metadata !== undefined && Object.keys(p.metadata).length > 0) lp.metadata = p.metadata;
    return lp;
  });
}

function legacyFile(p: Part, content: Record<string, unknown>): Record<string, unknown> {
  const f: Record<string, unknown> = {};
  if (p.filename) f.name = p.filename;
  if (p.mediaType) f.mimeType = p.mediaType;
  return { ...f, ...content };
}

/**
 * Reads a pre-1.0 message.
 *
 * @throws {A2AError} On a malformed part.
 */
export function fromLegacyMessage(v: unknown): Message {
  if (!isObject(v)) throw new A2AError("message must be an object");
  const m: Message = { role: v.role === "user" ? Role.User : Role.Agent, parts: [] };
  if (isObject(v.metadata)) m.metadata = v.metadata;
  const parts = v.parts ?? [];
  if (!Array.isArray(parts)) throw new A2AError("parts must be a list");
  parts.forEach((lp: unknown, i) => {
    if (!isObject(lp)) throw new A2AError(`parts[${i}]: a part must be an object`);
    let p: Part;
    switch (lp.type) {
      case "text":
      case undefined:
      case "":
        p = textPart(typeof lp.text === "string" ? lp.text : "");
        break;
      case "data":
        if (lp.data === undefined) throw new A2AError(`parts[${i}]: data part without data`);
        p = { data: lp.data, type: "data" };
        break;
      case "file": {
        const f = lp.file;
        if (!isObject(f)) throw new A2AError(`parts[${i}]: file part without file`);
        p = { type: "file" };
        if (typeof f.name === "string" && f.name !== "") p.filename = f.name;
        if (typeof f.mimeType === "string" && f.mimeType !== "") p.mediaType = f.mimeType;
        if (typeof f.uri === "string" && f.uri !== "") {
          p.url = f.uri;
        } else {
          const bytes = typeof f.bytes === "string" ? f.bytes : "";
          if (decodeBase64(bytes) === undefined) throw new A2AError(`parts[${i}]: file bytes: invalid Base64`);
          p.raw = bytes;
        }
        break;
      }
      default:
        throw new A2AError(`parts[${i}]: unknown part type ${JSON.stringify(lp.type)}`);
    }
    if (isObject(lp.metadata)) p.metadata = lp.metadata;
    m.parts.push(p);
  });
  return m;
}
