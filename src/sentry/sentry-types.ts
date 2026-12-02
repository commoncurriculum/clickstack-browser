import type { Attributes, Link, Span as OtelSpan } from "@opentelemetry/api";
import type { TimedEvent as OtelTimedEvent } from "@opentelemetry/sdk-trace";
import type {
  Span,
  SpanAttributes,
  SpanLink,
  SpanOrigin,
  TimedEvent,
  TransactionSource,
} from "@sentry/core";

// @sentry/core reads OpenTelemetry spans, links and events as they are, but the types differ:
// OpenTelemetry 1.10 types attribute values as `unknown`, and a link's `isRemote` as optional
// without `undefined`.

/** @internal */
export function sentrySpan(span: OtelSpan): Span {
  return span as unknown as Span;
}

/** @internal */
export function sentryLinks(links: Link[]): SpanLink[] {
  return links as unknown as SpanLink[];
}

/** @internal */
export function sentryEvents(events: OtelTimedEvent[]): TimedEvent[] {
  return events as unknown as TimedEvent[];
}

/** @internal */
export function sentryAttributes(attributes: Attributes): SpanAttributes {
  return attributes as SpanAttributes;
}

const SOURCES: readonly string[] = [
  "custom",
  "url",
  "route",
  "view",
  "component",
  "task",
] satisfies TransactionSource[];

/** @internal */
export function isTransactionSource(
  value: unknown,
): value is TransactionSource {
  return typeof value === "string" && SOURCES.includes(value);
}

/** @internal */
export function isSpanOrigin(value: unknown): value is SpanOrigin {
  return typeof value === "string" && /^(?:manual|auto)(?:\.|$)/.test(value);
}
