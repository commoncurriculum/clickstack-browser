import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  trace,
  type Span,
  type SpanOptions,
} from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { TracerProvider } from "@opentelemetry/sdk-trace";
import * as Sentry from "@sentry/browser";
import type { Event } from "@sentry/browser";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import {
  bodiesSentTo,
  load,
  resetAroundEachTest,
  started,
} from "../init/test-harness.ts";
import { SentrySpanProcessor } from "./span-processor.ts";

resetAroundEachTest();

const transactions: Event[] = [];
const ended: string[] = [];
let processor: SentrySpanProcessor;
let provider: TracerProvider;

beforeAll(() => {
  Sentry.init({
    dsn: "https://public@sentry.invalid/1",
    defaultIntegrations: false,
    traceLifecycle: "static",
    beforeSendTransaction: (event) => {
      transactions.push(event);
      return null;
    },
  });
  Sentry.getClient()?.on("spanEnd", (span) => {
    ended.push(Sentry.spanToJSON(span).name);
  });
});

beforeEach(() => {
  transactions.length = 0;
  ended.length = 0;
  processor = new SentrySpanProcessor();
  provider = new TracerProvider({
    resource: resourceFromAttributes({ "service.name": "web-app" }),
    spanProcessors: [processor],
  });
});

afterEach(async () => {
  await provider.shutdown();
});

function start(name: string, options: SpanOptions = {}, parent?: Span): Span {
  return provider
    .getTracer("test")
    .startSpan(
      name,
      options,
      parent ? trace.setSpan(ROOT_CONTEXT, parent) : ROOT_CONTEXT,
    );
}

async function sent(count = 1): Promise<Event[]> {
  await vi.waitFor(() => {
    expect(transactions).toHaveLength(count);
  });
  return transactions;
}

async function sentAlone(
  name: string,
  options: SpanOptions,
  status?: { code: SpanStatusCode; message?: string },
): Promise<Event> {
  const span = start(name, options);
  if (status) span.setStatus(status);
  span.end();
  const [event] = await sent();
  return event ?? {};
}

test("sends a root span as a transaction with the spans under it, under the same ids", async () => {
  const root = start("checkout", {
    attributes: { "app.action.id": "action-1" },
  });
  const child = start("send order", {}, root);
  const grandchild = start("encode patch", {}, child);
  grandchild.end();
  child.end();
  root.end();

  const [event] = await sent();
  const traceId = root.spanContext().traceId;
  expect(event).toMatchObject({
    type: "transaction",
    transaction: "checkout",
    transaction_info: { source: "custom" },
    contexts: {
      trace: {
        trace_id: traceId,
        span_id: root.spanContext().spanId,
        origin: "manual",
        status: "ok",
        data: {
          "app.action.id": "action-1",
          "sentry.origin": "manual",
          "sentry.segment.name.source": "custom",
        },
      },
      otel: { resource: { "service.name": "web-app" } },
    },
    spans: [
      {
        description: "send order",
        trace_id: traceId,
        span_id: child.spanContext().spanId,
        parent_span_id: root.spanContext().spanId,
      },
      {
        description: "encode patch",
        parent_span_id: child.spanContext().spanId,
      },
    ],
  });
  expect(event?.contexts?.trace).not.toHaveProperty("parent_span_id");
});

test("waits for the root to end, and sends a span that ends after its root as its own transaction", async () => {
  const root = start("click");
  const early = start("GET /api/v4/orders", {}, root);
  const late = start("GET /api/v4/carts", {}, root);
  early.end();
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(transactions).toHaveLength(0);

  root.end();
  await sent();
  late.end();

  const [first, second] = await sent(2);
  expect(first?.spans?.map((span) => span.description)).toEqual([
    "GET /api/v4/orders",
  ]);
  expect(second).toMatchObject({
    transaction: "GET /api/v4/carts",
    contexts: {
      trace: {
        trace_id: root.spanContext().traceId,
        parent_span_id: root.spanContext().spanId,
        data: { "sentry.parent_span_already_sent": true },
      },
    },
  });
});

test("keeps the children that end in the same tick as their root", async () => {
  const root = start("click");
  const child = start("render", {}, root);
  root.end();
  child.end();

  const [event] = await sent();
  expect(event?.spans?.map((span) => span.description)).toEqual(["render"]);
});

test("sends a span whose parent is remote as a transaction that continues the remote trace", async () => {
  const remote = trace.wrapSpanContext({
    traceId: "0af7651916cd43dd8448eb211c80319c",
    spanId: "b7ad6b7169203331",
    traceFlags: TraceFlags.SAMPLED,
    isRemote: true,
  });
  const span = start("process room:*", { kind: SpanKind.CONSUMER }, remote);
  span.end();

  const [event] = await sent();
  expect(event?.contexts?.trace).toMatchObject({
    trace_id: "0af7651916cd43dd8448eb211c80319c",
    parent_span_id: "b7ad6b7169203331",
    data: { "otel.kind": "CONSUMER" },
  });
});

test("sends nothing for a span that waited more than 5 minutes for its root", async () => {
  const root = start("click");
  start("stale", {}, root).end();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 300_001 });
  try {
    root.end();
    await processor.forceFlush();
  } finally {
    vi.useRealTimers();
  }

  const [event] = await sent();
  expect(event?.spans).toEqual([]);
});

test("sends the ended root spans on forceFlush, and forgets pending spans on shutdown", async () => {
  const root = start("click");
  start("pending", {}, root).end();
  await processor.shutdown();
  root.end();
  await processor.forceFlush();

  const [event] = await sent();
  expect(event?.spans).toEqual([]);
});

test("runs the Sentry client's span hooks", async () => {
  start("click").end();

  await sent();
  expect(ended).toEqual(["click"]);
});

test("names an HTTP client span after its method and URL, with the status of its response", async () => {
  const event = await sentAlone("GET", {
    kind: SpanKind.CLIENT,
    attributes: {
      "http.request.method": "GET",
      "url.full": "https://api.example.com/api/v4/orders?page=2#top",
      "http.response.status_code": 404,
    },
  });

  expect(event).toMatchObject({
    transaction: "GET https://api.example.com/api/v4/orders",
    transaction_info: { source: "url" },
    contexts: {
      trace: {
        op: "http.client",
        status: "not_found",
        data: {
          url: "https://api.example.com/api/v4/orders",
          "http.query": "page=2",
          "http.fragment": "top",
          "otel.kind": "CLIENT",
        },
      },
      response: { status_code: 404 },
    },
  });
});

test("names an HTTP server span after its route, or else its target", async () => {
  start("GET", {
    kind: SpanKind.SERVER,
    attributes: {
      "http.method": "POST",
      "http.route": "/carts/:id",
      "http.status_code": "500",
      "sentry.graphql.operation": ["f", "e", "d", "c", "b", "a"],
    },
  }).end();
  start("GET", {
    kind: SpanKind.SERVER,
    attributes: { "http.method": "GET", "http.target": "/carts/1?draft" },
  }).end();
  start("GET", {
    kind: SpanKind.CLIENT,
    attributes: { "http.method": "GET", "http.target": "/health?full" },
  }).end();

  const events = await sent(3);
  expect(
    events.map((event) => [event.transaction, event.transaction_info]),
  ).toEqual([
    ["POST /carts/:id (a, b, c, d, e, +1)", { source: "route" }],
    ["GET /carts/1", { source: "url" }],
    ["GET /health", { source: "url" }],
  ]);
  expect(events[0]?.contexts?.trace).toMatchObject({
    op: "http.server",
    status: "internal_error",
    data: { "http.response.status_code": "500" },
  });
});

test("keeps the name of a manual HTTP span, or one named by the app", async () => {
  start("fetch orders", {
    attributes: { "http.request.method": "GET", "url.full": "/api" },
  }).end();
  start("GET", {
    kind: SpanKind.CLIENT,
    attributes: {
      "http.request.method": "GET",
      "sentry.custom_span_name": "load orders",
      "sentry.http.prefetch": true,
    },
  }).end();

  const events = await sent(2);
  expect(
    events.map((event) => [event.transaction, event.contexts?.trace?.op]),
  ).toEqual([
    ["fetch orders", "http"],
    ["load orders", "http.client.prefetch"],
  ]);
  expect(events[1]?.contexts?.trace?.data).not.toHaveProperty(
    "sentry.custom_span_name",
  );
});

test("names a database span after its statement unless the app named it", async () => {
  start("query", {
    attributes: { "db.system.name": "clickhouse", "db.statement": "SELECT 1" },
  }).end();
  start("query", {
    attributes: {
      "db.system": "redis",
      "sentry.custom_span_name": "cache read",
    },
  }).end();
  start("query", {
    attributes: {
      "db.system": "redis",
      "sentry.segment.name.source": "custom",
    },
  }).end();

  const events = await sent(3);
  expect(
    events.map((event) => [
      event.transaction,
      event.transaction_info?.source,
      event.contexts?.trace?.op,
    ]),
  ).toEqual([
    ["SELECT 1", "task", "db"],
    ["cache read", "custom", "db"],
    ["query", "custom", "db"],
  ]);
});

test("gives RPC, messaging and FaaS spans their op, and keeps an op the app set", async () => {
  start("getOrders", { attributes: { "rpc.service": "Orders" } }).end();
  start("receive", { attributes: { "messaging.system": "kafka" } }).end();
  start("handler", { attributes: { "faas.trigger": "timer" } }).end();
  start("get", {
    attributes: {
      "db.system": "redis",
      "sentry.op": "cache.get",
      "sentry.origin": "auto.cache",
    },
  }).end();

  const events = await sent(4);
  expect(
    events.map((event) => [
      event.transaction_info?.source,
      event.contexts?.trace?.op,
      event.contexts?.trace?.origin,
    ]),
  ).toEqual([
    ["route", "rpc", "manual"],
    ["route", "message", "manual"],
    ["route", "timer", "manual"],
    ["custom", "cache.get", "auto.cache"],
  ]);
});

test("maps an error status to a Sentry status", async () => {
  start("a")
    .setStatus({ code: SpanStatusCode.ERROR, message: "not_found" })
    .end();
  start("b").setStatus({ code: SpanStatusCode.ERROR, message: "boom" }).end();
  start("c", { attributes: { "rpc.grpc.status_code": "14" } })
    .setStatus({ code: SpanStatusCode.ERROR })
    .end();
  start("d", { attributes: { "rpc.grpc.status_code": "99" } }).end();
  start("e").setStatus({ code: SpanStatusCode.OK }).end();

  const events = await sent(5);
  expect(events.map((event) => event.contexts?.trace?.status)).toEqual([
    "not_found",
    "internal_error",
    "unavailable",
    "unknown_error",
    "ok",
  ]);
});

test("sends a child span's status, events as measurements, and links", async () => {
  const root = start("click");
  const link = start("earlier");
  start("render", { links: [{ context: link.spanContext() }] }, root)
    .addEvent("lcp", {
      "sentry.measurement_unit": "millisecond",
      "sentry.measurement_value": 120,
    })
    .setStatus({ code: SpanStatusCode.ERROR })
    .end();
  root.end();

  const [event] = await sent();
  expect(event?.spans?.[0]).toMatchObject({
    status: "internal_error",
    measurements: { lcp: { value: 120, unit: "millisecond" } },
    links: [{ span_id: link.spanContext().spanId }],
  });
});

test("sends spans that init records to ClickStack and Sentry, in the same trace", async () => {
  const module = await load();
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    replay: false,
    spanProcessors: [new SentrySpanProcessor()],
  });
  await started(module);

  const span = trace
    .getTracer("test")
    .startSpan("action example", { root: true });
  span.end();

  await vi.waitFor(() => {
    expect(transactions.map((event) => event.transaction)).toContain(
      "action example",
    );
  });
  await module.shutdown();
  expect(
    transactions.find((event) => event.transaction === "action example")
      ?.contexts?.trace?.trace_id,
  ).toBe(span.spanContext().traceId);
  expect((await bodiesSentTo("/v1/traces")).join()).toContain(
    span.spanContext().traceId,
  );
});
