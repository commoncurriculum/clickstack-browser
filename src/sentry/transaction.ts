/*! Derived from sentry-javascript, MIT License, Copyright (c) 2019 Functional Software, Inc. dba Sentry. See NOTICE. */
import type { Attributes } from "@opentelemetry/api";
import type { Span } from "@opentelemetry/sdk-trace";
import { ATTR_HTTP_RESPONSE_STATUS_CODE } from "@opentelemetry/semantic-conventions";
import {
  convertSpanLinksForEnvelope,
  getCapturedScopesOnSpan,
  getDynamicSamplingContextFromSpan,
  getStatusMessage,
  SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME,
  SEMANTIC_ATTRIBUTE_SENTRY_OP,
  SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN,
  SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE,
  spanTimeInputToSeconds,
  timedEventsToMeasurements,
  type Measurements,
  type SpanJSON,
  type TransactionEvent,
} from "@sentry/core";
import { describe, SENTRY_SOURCE, sentryStatus } from "./describe.ts";
import {
  sentryAttributes,
  sentryEvents,
  sentryLinks,
  sentrySpan,
} from "./sentry-types.ts";

const MAX_SPAN_COUNT = 1000;

/**
 * A Sentry transaction for an ended root span and the ended spans under it.
 *
 * @param parentSent - The root has a local parent that an earlier transaction already sent.
 * @internal
 */
export function toTransaction(
  root: Span,
  descendants: Span[],
  parentSent: boolean,
): TransactionEvent {
  const { op, description, data, origin, source } = describe(root);
  const sampleRate = root.attributes[SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE];
  const attributes: Attributes = {
    [SENTRY_SOURCE]: source,
    [SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE]: sampleRate,
    [SEMANTIC_ATTRIBUTE_SENTRY_OP]: op,
    [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: origin,
    ...data,
    ...withoutCarriers(root.attributes),
    ...(parentSent && { "sentry.parent_span_already_sent": true }),
  };
  const statusCode = attributes[ATTR_HTTP_RESPONSE_STATUS_CODE];
  const { traceId, spanId } = root.spanContext();
  const scopes = getCapturedScopesOnSpan(sentrySpan(root));
  const spans = descendants.map(toSpanJson);

  return {
    type: "transaction",
    transaction: description,
    transaction_info: { source },
    start_timestamp: spanTimeInputToSeconds(root.startTime),
    timestamp: spanTimeInputToSeconds(root.endTime),
    contexts: {
      trace: {
        trace_id: traceId,
        span_id: spanId,
        ...parentSpanId(root),
        data: attributes,
        ...(op !== undefined && { op }),
        origin,
        status: getStatusMessage(sentryStatus(root)),
        ...linksOf(root),
      },
      otel: { resource: root.resource.attributes },
      ...(typeof statusCode === "number" && {
        response: { status_code: statusCode },
      }),
    },
    spans:
      spans.length > MAX_SPAN_COUNT
        ? spans
            .sort((a, b) => a.start_timestamp - b.start_timestamp)
            .slice(0, MAX_SPAN_COUNT)
        : spans,
    ...measurementsOf(root),
    sdkProcessingMetadata: {
      ...(scopes.scope && { capturedSpanScope: scopes.scope }),
      ...(scopes.isolationScope && {
        capturedSpanIsolationScope: scopes.isolationScope,
      }),
      ...(typeof sampleRate === "number" && { sampleRate }),
      dynamicSamplingContext: getDynamicSamplingContextFromSpan(
        sentrySpan(root),
      ),
    },
  };
}

function toSpanJson(span: Span): SpanJSON {
  const { op, description, data, origin } = describe(span);
  const { traceId, spanId } = span.spanContext();

  return {
    trace_id: traceId,
    span_id: spanId,
    ...parentSpanId(span),
    description,
    ...(op !== undefined && { op }),
    origin,
    data: sentryAttributes({
      [SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: origin,
      [SEMANTIC_ATTRIBUTE_SENTRY_OP]: op,
      ...withoutCarriers(span.attributes),
      ...data,
    }),
    start_timestamp: spanTimeInputToSeconds(span.startTime),
    timestamp: spanTimeInputToSeconds(span.endTime),
    status: getStatusMessage(sentryStatus(span)),
    ...measurementsOf(span),
    ...linksOf(span),
  };
}

function linksOf(span: Span): Pick<SpanJSON, "links"> {
  const links = convertSpanLinksForEnvelope(sentryLinks(span.links));
  return links ? { links } : {};
}

function measurementsOf(span: Span): { measurements?: Measurements } {
  const measurements = timedEventsToMeasurements(sentryEvents(span.events));
  return measurements && Object.keys(measurements).length > 0
    ? { measurements }
    : {};
}

function parentSpanId(span: Span): { parent_span_id?: string } {
  const parent = span.parentSpanContext;
  return parent ? { parent_span_id: parent.spanId } : {};
}

const CARRIERS: readonly string[] = [
  SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE,
  SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME,
];

function withoutCarriers(attributes: Attributes): Attributes {
  return Object.fromEntries(
    Object.entries(attributes).filter(([key]) => !CARRIERS.includes(key)),
  );
}
