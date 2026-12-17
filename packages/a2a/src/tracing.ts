/**
 * Trace propagation across an A2A call.
 *
 * A {@link Client} with a tracer runs each JSON-RPC call in a client span and
 * sends the span's trace context in the W3C `traceparent` and `tracestate`
 * headers. A {@link Server} with a tracer continues that trace in a server
 * span, and the handler's {@link RunContext} carries it under
 * `OTEL_CONTEXT_KEY`, so the spans the agent starts join the caller's trace.
 *
 * The headers are read and written with OpenTelemetry's W3C Trace Context
 * propagator, so propagation needs no global propagator to be registered.
 *
 * @module
 */

import type { RunContext } from "@galdor/core";
import { OTEL_CONTEXT_KEY } from "@galdor/core/observability";
import {
  type Context,
  defaultTextMapGetter,
  defaultTextMapSetter,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  type Tracer,
  trace,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  METHOD_CANCEL_TASK,
  METHOD_CREATE_PUSH_CONFIG,
  METHOD_DELETE_PUSH_CONFIG,
  METHOD_GET_EXTENDED_AGENT_CARD,
  METHOD_GET_PUSH_CONFIG,
  METHOD_GET_TASK,
  METHOD_LIST_PUSH_CONFIGS,
  METHOD_LIST_TASKS,
  METHOD_SEND_MESSAGE,
  METHOD_SEND_STREAMING_MESSAGE,
  METHOD_SUBSCRIBE_TO_TASK,
  METHOD_TASKS_GET,
  METHOD_TASKS_SEND,
} from "./types.ts";

/** An OpenTelemetry tracer. */
export type { Tracer };

const propagator = new W3CTraceContextPropagator();

/** Header values as a carrier for the propagator. */
function carrier(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

/**
 * Reads the trace context of W3C `traceparent` and `tracestate` headers.
 *
 * @returns A context whose span is the remote caller's, or the root context
 * when the headers are absent or malformed.
 */
function extract(headers: Headers): Context {
  return propagator.extract(ROOT_CONTEXT, carrier(headers), defaultTextMapGetter);
}

/** Writes a span's trace context into W3C `traceparent` and `tracestate` headers. */
function inject(span: Span, headers: Headers): void {
  const out: Record<string, string> = {};
  propagator.inject(trace.setSpan(ROOT_CONTEXT, span), out, defaultTextMapSetter);
  for (const [k, v] of Object.entries(out)) headers.set(k, v);
}

/** `server.address` and, when present, `server.port` of a host[:port] value. */
function hostAttrs(hostport: string): Record<string, string | number> {
  if (hostport === "") return {};
  let host = hostport;
  let port = "";
  const bracket = /^\[([^\]]*)\](?::(\d*))?$/.exec(hostport);
  if (bracket !== null) {
    host = bracket[1] ?? "";
    port = bracket[2] ?? "";
  } else {
    const i = hostport.lastIndexOf(":");
    if (i >= 0 && hostport.indexOf(":") === i) {
      host = hostport.slice(0, i);
      port = hostport.slice(i + 1);
    }
  }
  const attrs: Record<string, string | number> = { "server.address": host };
  if (/^\d+$/.test(port)) attrs["server.port"] = Number(port);
  return attrs;
}

/** The JSON-RPC methods a server span may be named after. */
const KNOWN_METHODS: ReadonlySet<string> = new Set([
  METHOD_SEND_MESSAGE,
  METHOD_SEND_STREAMING_MESSAGE,
  METHOD_GET_TASK,
  METHOD_LIST_TASKS,
  METHOD_CANCEL_TASK,
  METHOD_SUBSCRIBE_TO_TASK,
  METHOD_CREATE_PUSH_CONFIG,
  METHOD_GET_PUSH_CONFIG,
  METHOD_LIST_PUSH_CONFIGS,
  METHOD_DELETE_PUSH_CONFIG,
  METHOD_GET_EXTENDED_AGENT_CARD,
  METHOD_TASKS_SEND,
  METHOD_TASKS_GET,
]);

/** One call's span, or none when tracing is off. */
export interface CallSpan {
  /** Writes the span's trace context into request headers. */
  inject(headers: Headers): void;
  /** Records `err`, when set, and ends the span. Later calls do nothing. */
  end(err?: unknown): void;
}

const NO_SPAN: CallSpan = { inject() {}, end() {} };

function wrap(span: Span): CallSpan {
  let ended = false;
  return {
    inject: (headers) => inject(span, headers),
    end(err) {
      if (ended) return;
      ended = true;
      if (err !== undefined) {
        const e = err instanceof Error ? err : new Error(String(err));
        span.recordException(e);
        span.setStatus({ code: SpanStatusCode.ERROR, message: e.message });
      }
      span.end();
    },
  };
}

/**
 * Starts the client span of one call. Its parent is the span the caller's
 * {@link RunContext} carries under `OTEL_CONTEXT_KEY`, or the tracer's active
 * context.
 */
export function startClientSpan(tracer: Tracer | undefined, method: string, rawURL: string, ctx: RunContext | undefined): CallSpan {
  if (tracer === undefined) return NO_SPAN;
  let attrs: Record<string, string | number> = { "rpc.system": "jsonrpc", "rpc.method": method };
  try {
    attrs = { ...attrs, ...hostAttrs(new URL(rawURL).host) };
  } catch {
    // An unparsable URL fails the call itself; the span just lacks the host.
  }
  const opts = { kind: SpanKind.CLIENT, attributes: attrs };
  const parent = ctx?.values?.get(OTEL_CONTEXT_KEY) as Context | undefined;
  return wrap(parent !== undefined ? tracer.startSpan(method, opts, parent) : tracer.startSpan(method, opts));
}

/**
 * Continues the trace named by a request's `traceparent` header in a server
 * span for `method`. Returns the span and the context the handler runs under.
 */
export function startServerSpan(tracer: Tracer | undefined, req: Request, method: string): { span: CallSpan; otel?: Context } {
  if (tracer === undefined) return { span: NO_SPAN };
  // The method comes from the caller: keep unknown values out of span names
  // and attributes.
  const name = KNOWN_METHODS.has(method) ? method : "unknown";
  const parent = extract(req.headers);
  let host = req.headers.get("host") ?? "";
  if (host === "") {
    try {
      host = new URL(req.url).host;
    } catch {
      host = "";
    }
  }
  const span = tracer.startSpan(
    name,
    { kind: SpanKind.SERVER, attributes: { "rpc.system": "jsonrpc", "rpc.method": name, ...hostAttrs(host) } },
    parent,
  );
  return { span: wrap(span), otel: trace.setSpan(parent, span) };
}

/** The {@link RunContext} a handler runs under: its signal and, when traced, its span. */
export function handlerContext(signal: AbortSignal, otel: Context | undefined): RunContext {
  if (otel === undefined) return { signal };
  return { signal, values: new Map<string, unknown>([[OTEL_CONTEXT_KEY, otel]]) };
}
