/**
 * OpenTelemetry-native tracing for galdor.
 *
 * Instrument providers, tools and the graph runtime so they emit spans (and,
 * with a meter, metrics) following the OpenTelemetry GenAI semantic
 * conventions, then persist those spans to a SQLite store that the CLI and
 * dashboard read. Supply any OTel TracerProvider, or call {@link setupTracing}
 * to wire up the SQLite-backed pipeline in one call.
 *
 * @module
 */

export * from "./attrs.ts";
export {
  agentNameFromContext,
  OTEL_CONTEXT_KEY,
  runIdFromContext,
  spanLabelFromContext,
  withAgentName,
  withRunId,
  withSpanLabel,
} from "./context.ts";
export {
  type ExporterOptions,
  SQLiteSpanExporter,
  setupTracing,
  type Tracing,
} from "./exporter.ts";
export { asAgent, type TraceOptions, traceHooks } from "./hooks.ts";
export { type InstrumentOptions, instrumentProvider, instrumentRegistry, instrumentTool } from "./instrument.ts";
export { decodeInputMessages, decodeOutputMessages, decodeToolDefinitions } from "./semconv.ts";
export { recordGraphSpec } from "./spec.ts";
