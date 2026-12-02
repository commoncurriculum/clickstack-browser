/*! Derived from sentry-javascript, MIT License, Copyright (c) 2019 Functional Software, Inc. dba Sentry. See NOTICE. */
import { ROOT_CONTEXT, trace, type Context } from "@opentelemetry/api";
import type { Span, SpanProcessor } from "@opentelemetry/sdk-trace";
import {
  addChildSpanToSpan,
  captureEvent,
  debounce,
  getClient,
  getDefaultCurrentScope,
  getDefaultIsolationScope,
  logSpanEnd,
  logSpanStart,
  setCapturedScopesOnSpan,
} from "@sentry/core";
import { sentrySpan } from "./sentry-types.ts";
import { toTransaction } from "./transaction.ts";

const PENDING_MS = 300_000;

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
export class SentrySpanProcessor implements SpanProcessor {
  readonly #pending = new Map<Span, number>();
  readonly #sent = new Map<string, number>();
  readonly #flushSoon = debounce(
    () => {
      this.#flush();
    },
    1,
    { maxWait: 100 },
  );

  onStart(span: Span, parentContext: Context): void {
    const started = sentrySpan(span);
    const parent = trace.getSpan(parentContext);
    if (parent && !parent.spanContext().isRemote) {
      addChildSpanToSpan(sentrySpan(parent), started);
    }
    if (parentContext === ROOT_CONTEXT) {
      setCapturedScopesOnSpan(
        started,
        getDefaultCurrentScope(),
        getDefaultIsolationScope(),
      );
    }
    logSpanStart(started);
    getClient()?.emit("spanStart", started);
  }

  onEnd(span: Span): void {
    const ended = sentrySpan(span);
    logSpanEnd(ended);
    getClient()?.emit("spanEnd", ended);
    this.#pending.set(span, Date.now());
    const parentId = localParentId(span);
    if (parentId === undefined || this.#sent.has(parentId)) {
      this.#flushSoon();
    }
  }

  forceFlush(): Promise<void> {
    this.#flush();
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    this.#flushSoon.cancel();
    this.#pending.clear();
    this.#sent.clear();
    return Promise.resolve();
  }

  #flush(): void {
    this.#flushSoon.cancel();
    const now = Date.now();
    for (const [spanId, expires] of this.#sent) {
      if (expires <= now) this.#sent.delete(spanId);
    }
    for (const [span, ended] of this.#pending) {
      if (ended <= now - PENDING_MS) this.#pending.delete(span);
    }

    const children = new Map<string, Span[]>();
    for (const span of this.#pending.keys()) {
      const parentId = localParentId(span);
      if (parentId === undefined) continue;
      const siblings = children.get(parentId);
      if (siblings) siblings.push(span);
      else children.set(parentId, [span]);
    }
    const descendants = (span: Span): Span[] =>
      (children.get(span.spanContext().spanId) ?? []).flatMap((child) => [
        child,
        ...descendants(child),
      ]);

    const roots = [...this.#pending.keys()].filter((span) => {
      const parentId = localParentId(span);
      return parentId === undefined || this.#sent.has(parentId);
    });
    for (const root of roots) {
      const sent = [root, ...descendants(root)];
      captureEvent(
        toTransaction(root, sent.slice(1), localParentId(root) !== undefined),
      );
      for (const span of sent) {
        this.#pending.delete(span);
        this.#sent.set(span.spanContext().spanId, now + PENDING_MS);
      }
    }
  }
}

function localParentId(span: Span): string | undefined {
  const parent = span.parentSpanContext;
  return parent && !parent.isRemote ? parent.spanId : undefined;
}
