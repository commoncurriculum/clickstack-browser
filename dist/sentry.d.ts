import { Context } from "@opentelemetry/api";
import { Span, SpanProcessor } from "@opentelemetry/sdk-trace";
/**
 * Sends ended OpenTelemetry spans to Sentry as transactions, through the Sentry client that
 * `@sentry/browser` set up, the way `SentrySpanProcessor` of `@sentry/opentelemetry` 10 did.
 *
 * @remarks
 * Pass it in `spanProcessors`. Each root span becomes a transaction, with the spans under it as its
 * child spans, under the same trace and span ids. Spans wait up to 5 minutes for their root to end;
 * a span that ends after its root was sent becomes a transaction of its own. Sentry's
 * `tracesSampleRate` does not apply: every span the OpenTelemetry sampler records is sent, and
 * `beforeSendTransaction` can drop a transaction.
 *
 * @example
 * ```ts
 * import * as Sentry from "@sentry/browser";
 * import { init } from "@clickhouse/clickstack-browser";
 * import { SentrySpanProcessor } from "@clickhouse/clickstack-browser/sentry";
 *
 * Sentry.init({ dsn: "https://public@example.ingest.sentry.io/1" });
 * init({
 *   endpoint: "https://otel.example.com",
 *   serviceName: "web-app",
 *   spanProcessors: [new SentrySpanProcessor()],
 * });
 * ```
 */
export declare class SentrySpanProcessor implements SpanProcessor {
  #private;
  onStart(span: Span, parentContext: Context): void;
  onEnd(span: Span): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}
