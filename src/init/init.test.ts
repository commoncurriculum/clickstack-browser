import {
  type Attributes,
  diag,
  DiagLogLevel,
  logs,
  SeverityNumber,
  trace,
} from "@opentelemetry/api";
import { startLogsSdk } from "@opentelemetry/browser-sdk/logs";
import {
  SessionManager,
  type Session,
} from "@opentelemetry/browser-sdk/session";
import {
  LoggerProvider,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { expect, test, vi } from "vitest";
import type { RecordFunction } from "../replay/recorder.ts";
import { setAttributes } from "../rum/attributes.ts";
import { recordException } from "../rum/exceptions.ts";
import { setUser } from "../rum/user.ts";
import {
  attribute,
  bodiesSentTo,
  isReplay,
  load,
  logRecords,
  requests,
  resetAroundEachTest,
  rumBodies,
  sentTo,
  started,
  type OtlpJson,
} from "./test-harness.ts";

resetAroundEachTest();

function storedSessionId(): string | undefined {
  const stored = localStorage.getItem("opentelemetry-session");
  return stored === null
    ? undefined
    : (JSON.parse(stored) as { id: string }).id;
}

// Upstream warns whenever a signal has no exportConfig.url, and one would add a second exporter
const UPSTREAM_EXPORT_WARNINGS = [
  [
    "Export configuration URL is missing. Configured processors should handle LogRecord exports.",
  ],
  [
    "Export configuration URL is missing. Configured processors should handle Span exports.",
  ],
];

// Instrumentations warn through component loggers, which spying on diag.warn misses. Upstream
// replaces the diag logger on its first start on the page, so that start happens first.
function recordDiagWarnings(): unknown[][] {
  startLogsSdk({ setGlobals: false, processors: [], logLevel: "WARN" });
  const warnings: unknown[][] = [];
  const ignore = (): void => undefined;
  diag.setLogger(
    {
      warn: (...args) => warnings.push(args),
      error: ignore,
      info: ignore,
      debug: ignore,
      verbose: ignore,
    },
    { logLevel: DiagLogLevel.WARN, suppressOverrideMessage: true },
  );

  return warnings;
}

async function replayBodies(): Promise<string[]> {
  return (await bodiesSentTo("/otel/v1/logs")).filter(isReplay);
}

// The number of spans or log records in one OTLP/JSON request body
function recordCount(body: string | undefined): number {
  const json = JSON.parse(body ?? "{}") as OtlpJson;
  const spans = (json.resourceSpans ?? []).flatMap((r) =>
    r.scopeSpans.flatMap((s) => s.spans),
  );
  const records = (json.resourceLogs ?? []).flatMap((r) =>
    r.scopeLogs.flatMap((s) => s.logRecords),
  );

  return spans.length + records.length;
}

test("sends spans with the session, the user and the resource to the endpoint", async () => {
  setUser({ id: "user-1" });
  const module = await load();
  module.init({
    endpoint: "/otel",
    apiKey: "key-1",
    serviceName: "web-app",
    serviceVersion: "2.0.0",
    replay: false,
  });
  const sessionId = await started(module);
  expect(sessionId).toBe(storedSessionId());

  // The fetch span ends once the instrumentation has read the response body.
  await (await fetch("/api/items")).text();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await module.shutdown();

  const [traces] = sentTo("/otel/v1/traces");
  expect(traces?.url).toBe(`${location.origin}/otel/v1/traces`);
  expect(new Headers(traces?.init?.headers).get("authorization")).toBe("key-1");
  const body = await rumBodies("/otel/v1/traces");
  expect(body).toContain(
    '"key":"session.id","value":{"stringValue":"' + sessionId + '"}',
  );
  expect(body).toContain('"key":"user.id","value":{"stringValue":"user-1"}');
  expect(body).toContain(
    '"key":"service.name","value":{"stringValue":"web-app"}',
  );
  expect(body).toContain(
    '"key":"service.version","value":{"stringValue":"2.0.0"}',
  );
  expect(body).toContain(
    '"key":"telemetry.distro.name","value":{"stringValue":"clickstack-browser"}',
  );
  expect(await replayBodies()).toEqual([]);
  expect(module.getSessionId()).toBeNull();
});

test("adds trace headers to requests to the listed origins only", async () => {
  const module = await load();
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    replay: false,
    traceOrigins: ["https://example-api.clickhouse.com"],
  });

  await started(module);

  await fetch("https://example-api.clickhouse.com/users?id=1");
  await fetch("https://other-example-api.clickhouse.com/users");

  const headerOf = (url: string): string | null =>
    new Headers(requests.find((r) => r.url === url)?.init?.headers).get(
      "traceparent",
    );
  expect(headerOf("https://example-api.clickhouse.com/users?id=1")).toMatch(
    /^00-[0-9a-f]{32}-/,
  );
  expect(headerOf("https://other-example-api.clickhouse.com/users")).toBeNull();
});

test("records no spans for requests to ignoreUrls, nor failed loads of them", async () => {
  const module = await load();
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    replay: false,
    ignoreUrls: [
      "https://example-api.clickhouse.com/exact",
      /\/longpoll(?:[/?#]|$)/,
      /\/ignored-ad\.js$/,
    ],
  });

  await started(module);

  for (const url of [
    "https://example-api.clickhouse.com/exact",
    "https://example-api.clickhouse.com/socket/longpoll?token=1",
    "https://example-api.clickhouse.com/recorded",
  ]) {
    await (await fetch(url)).text();
  }
  for (const src of ["/ignored-ad.js", "/recorded-missing.js"]) {
    const script = Object.assign(document.createElement("script"), { src });
    document.body.append(script);
    await new Promise((resolve) => {
      script.addEventListener("error", resolve);
    });
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  await module.shutdown();

  const traces = await rumBodies("/otel/v1/traces");
  expect(traces).toContain("https://example-api.clickhouse.com/recorded");
  expect(traces).not.toContain("https://example-api.clickhouse.com/exact");
  expect(traces).not.toContain("longpoll");

  const logs = await rumBodies("/otel/v1/logs");
  expect(logs).toContain("recorded-missing.js");
  expect(logs).not.toContain("ignored-ad.js");
});

test("hands ended spans to spanProcessors with the attributes this package adds", async () => {
  const ended: ReadableSpan[] = [];
  const module = await load();
  setUser({ id: "user-1" });
  setAttributes({ "app.plan": "pro" });
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    replay: false,
    spanProcessors: [
      {
        onStart: () => undefined,
        onEnd: (span) => ended.push(span),
        forceFlush: () => Promise.resolve(),
        shutdown: () => Promise.resolve(),
      },
    ],
  });

  const sessionId = await started(module);
  trace.getTracer("test").startSpan("action example").end();
  await module.shutdown();

  expect(ended.map((span) => [span.name, span.attributes])).toEqual([
    [
      "action example",
      expect.objectContaining({
        "session.id": sessionId,
        "user.id": "user-1",
        "app.plan": "pro",
      }),
    ],
  ]);
  expect(await rumBodies("/otel/v1/traces")).toContain("action example");
});

test("sends web vitals with no trace, even while an interaction is open", async () => {
  const warnings = recordDiagWarnings();
  const module = await load();
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    replay: false,
    interactions: true,
  });
  await started(module);

  await new Promise((resolve) => setTimeout(resolve, 200));
  await module.shutdown();

  const vitals = logRecords(await rumBodies("/otel/v1/logs")).filter(
    (record) => record.eventName === "browser.web_vital",
  );
  expect(vitals.length).toBeGreaterThan(0);
  for (const vital of vitals) {
    expect(vital.traceId ?? "").toBe("");
    expect(vital.spanId ?? "").toBe("");
  }
  expect(warnings).toEqual(UPSTREAM_EXPORT_WARNINGS);
});

test("takes session ids from sessionIdGenerator and keeps sessions in sessionStore", async () => {
  let stored: Session | null = null;
  const module = await load();
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    replay: false,
    sessionIdGenerator: { generateSessionId: () => "app-session-1" },
    sessionStore: {
      save: (session) => {
        stored = session;
        return Promise.resolve();
      },
      get: () => Promise.resolve(stored),
    },
  });

  expect(await started(module)).toBe("app-session-1");
  trace.getTracer("test").startSpan("action example").end();
  await module.shutdown();

  expect(stored).toMatchObject({ id: "app-session-1" });
  expect(storedSessionId()).toBeUndefined();
  expect(await rumBodies("/otel/v1/traces")).toContain("app-session-1");
});

test("records the environment, and passes every URL through sanitizeUrl", async () => {
  const module = await load();
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    environment: "staging",
    sanitizeUrl: (url) =>
      url.replace(location.origin, "https://sanitized.example"),
  });
  await started(module);

  await (await fetch("/api/items?token=1")).text();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await module.shutdown();

  const rum =
    (await rumBodies("/otel/v1/traces")) + (await rumBodies("/otel/v1/logs"));
  expect(rum).toContain(
    '"key":"deployment.environment.name","value":{"stringValue":"staging"}',
  );
  expect(rum).toContain(
    '"key":"url.full","value":{"stringValue":"https://sanitized.example/api/items?token=1"}',
  );
  expect(rum).toContain(
    '"key":"browser.document.url.full","value":{"stringValue":"https://sanitized.example/',
  );
  // The timing events have no upstream hook, so this package rewrites their URL.
  expect(rum).toContain('"eventName":"browser.resource_timing"');
  expect(rum).toContain('"eventName":"browser.navigation_timing"');
  expect(rum).not.toContain(location.origin);

  const [replay] = await replayBodies();
  expect(replay).toContain(
    '"key":"deployment.environment.name","value":{"stringValue":"staging"}',
  );
  expect(replay).toContain(String.raw`\"href\":\"https://sanitized.example/`);
});

test("sends traces and logs to their own endpoints, replay included", async () => {
  const module = await load();
  module.init({
    tracesEndpoint:
      "https://traces.example-collector.clickhouse.com/custom/traces",
    logsEndpoint: "/collector/logs",
    serviceName: "web-app",
  });
  await started(module);

  await (await fetch("/api/items")).text();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await module.shutdown();

  const logsUrl = `${location.origin}/collector/logs`;

  expect(
    requests.some(
      (r) =>
        r.url ===
        "https://traces.example-collector.clickhouse.com/custom/traces",
    ),
  ).toBe(true);
  const logs = await bodiesSentTo("/collector/logs");
  expect(sentTo("/collector/logs").every((r) => r.url === logsUrl)).toBe(true);
  expect(logs.some(isReplay)).toBe(true);
  expect(logs.some((b) => !isReplay(b))).toBe(true);
});

test("a signal endpoint replaces only its own URL", async () => {
  const module = await load();
  module.init({
    endpoint: "/otel",
    tracesEndpoint: "https://traces.example-collector.clickhouse.com/v1/traces",
    serviceName: "web-app",
    replay: false,
  });
  await started(module);

  await (await fetch("/api/items")).text();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await module.shutdown();

  expect(
    requests.some(
      (r) =>
        r.url === "https://traces.example-collector.clickhouse.com/v1/traces",
    ),
  ).toBe(true);
  expect(sentTo("/otel/v1/logs").length).toBeGreaterThan(0);
  expect(sentTo("/otel/v1/traces")).toEqual([]);
});

test("records resource attributes, which explicit options win over", async () => {
  const module = await load();
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    serviceVersion: "2.0.0",
    resourceAttributes: {
      "service.namespace": "shop",
      "service.name": "ignored",
      "service.version": "ignored",
    },
  });
  await started(module);

  await (await fetch("/api/items")).text();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await module.shutdown();

  const traces = await rumBodies("/otel/v1/traces");

  expect(traces).toContain(
    '"key":"service.namespace","value":{"stringValue":"shop"}',
  );
  expect(traces).toContain(
    '"key":"service.name","value":{"stringValue":"web-app"}',
  );
  expect(traces).not.toContain("ignored");

  const [replay] = await replayBodies();
  expect(replay).toContain(
    '"key":"service.namespace","value":{"stringValue":"shop"}',
  );
});

test("setAttributes adds its attributes to later telemetry, and SDK and user keys win", async () => {
  setAttributes({
    "app.team.name": "core",
    "user.id": "custom",
    "session.id": "custom",
  });
  setUser({ id: "user-1" });
  const module = await load();
  module.init({ endpoint: "/otel", serviceName: "web-app", replay: false });
  const sessionId = await started(module);

  await (await fetch("/api/items")).text();
  recordException(new Error("caught"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await module.shutdown();

  const body =
    (await rumBodies("/otel/v1/traces")) + (await rumBodies("/otel/v1/logs"));

  expect(body).toContain(
    '"key":"app.team.name","value":{"stringValue":"core"}',
  );
  expect(body).toContain('"key":"user.id","value":{"stringValue":"user-1"}');
  expect(body).toContain(
    '"key":"session.id","value":{"stringValue":"' + sessionId + '"}',
  );
  expect(body).not.toContain('"stringValue":"custom"');
});

test("warns about unknown options and drops a signal path from the endpoint", async () => {
  const warn = vi.spyOn(diag, "warn");
  const options = {
    endpoint: "/otel/v1/traces",
    serviceName: "web-app",
    replay: false,
    disableReplay: true,
  };
  const module = await load();
  module.init(options);
  await started(module);

  await (await fetch("/api/items")).text();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await module.shutdown();

  expect(sentTo("/otel/v1/traces").length).toBeGreaterThan(0);
  expect(requests.some((r) => r.url.includes("/v1/traces/v1/"))).toBe(false);

  const messages = warn.mock.calls.map((call) => call[0]);

  expect(messages.some((m) => m.includes("disableReplay"))).toBe(true);
  expect(messages.some((m) => m.includes("/v1/traces"))).toBe(true);
});

test("an init without an endpoint does not block a later valid one", async () => {
  vi.spyOn(diag, "error").mockImplementation(() => undefined);
  const module = await load();
  module.init({ serviceName: "web-app" });
  module.init({ endpoint: "/otel", serviceName: "web-app", replay: false });

  expect(await started(module)).toMatch(/^[0-9a-f]{32}$/);
});

test("sends a full batch of 64 records at once instead of waiting for the timer", async () => {
  const module = await load();
  module.init({ endpoint: "/otel", serviceName: "web-app", replay: false });
  await started(module);

  for (let i = 0; i < 65; i++) {
    await (await fetch("/api/items")).text();
    recordException(new Error(`caught-${String(i)}`));
  }

  // The timers wait 5 seconds; vi.waitFor gives up after 1
  await vi.waitFor(() => {
    expect(sentTo("/otel/v1/traces").length).toBeGreaterThan(0);
    expect(sentTo("/otel/v1/logs").length).toBeGreaterThan(0);
  });
  expect(recordCount((await bodiesSentTo("/otel/v1/traces"))[0])).toBe(64);
  expect(recordCount((await bodiesSentTo("/otel/v1/logs"))[0])).toBe(64);
});

test("captures the console methods of the chosen level", async () => {
  const module = await load();
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    replay: false,
    console: "warn",
  });
  await started(module);

  // eslint-disable-next-line no-console -- The test checks which console calls are captured.
  console.warn("warn-message");
  // eslint-disable-next-line no-console -- The test checks which console calls are captured.
  console.info("info-message");
  await module.shutdown();

  expect(await rumBodies("/otel/v1/logs")).toContain("warn-message");
  expect(await rumBodies("/otel/v1/logs")).not.toContain("info-message");
  expect(await rumBodies("/otel/v1/logs")).not.toContain('"key":"exception.');
});

test("records errors passed to the console with their message and stack", async () => {
  const module = await load();
  module.init({ endpoint: "/otel", serviceName: "web-app", replay: false });
  await started(module);

  // Firefox and Safari stacks hold only the frames.
  const framesOnly = new Error("bad");
  framesOnly.stack = "handler@app.js:1:2";
  // eslint-disable-next-line no-console -- The test checks how console arguments are recorded.
  console.error("failed:", new Error("boom"), { id: 1 });
  // eslint-disable-next-line no-console -- The test checks how console arguments are recorded.
  console.error(framesOnly);
  await module.shutdown();

  const body = await rumBodies("/otel/v1/logs");
  expect(body).toContain(String.raw`failed: Error: boom\n    at `);
  expect(body).toContain(String.raw`{\"id\":1}`);
  expect(body).toContain(String.raw`Error: bad\nhandler@app.js:1:2`);
  expect(body).toContain(
    '"key":"exception.message","value":{"stringValue":"boom"}',
  );
  expect(body).toContain(
    '"key":"exception.message","value":{"stringValue":"bad"}',
  );
});

test("recordException sends an exception event under the session", async () => {
  const module = await load();
  module.init({ endpoint: "/otel", serviceName: "web-app", replay: false });
  const sessionId = await started(module);

  recordException(new Error("caught"), { "app.operation": "checkout" });
  await module.shutdown();

  const body = await rumBodies("/otel/v1/logs");

  expect(body).toContain(
    '"key":"exception.message","value":{"stringValue":"caught"}',
  );
  expect(body).toContain(
    '"key":"app.operation","value":{"stringValue":"checkout"}',
  );
  expect(body).toContain(
    '"key":"session.id","value":{"stringValue":"' + sessionId + '"}',
  );
});

test("recordException sends the severity it is given", async () => {
  const module = await load();
  module.init({ endpoint: "/otel", serviceName: "web-app", replay: false });
  await started(module);

  recordException(new Error("ended the session"), undefined, {
    severityNumber: SeverityNumber.FATAL,
  });
  recordException(new Error("caught"));
  await module.shutdown();

  const records = logRecords(await rumBodies("/otel/v1/logs")).filter(
    (record) => record.eventName === "exception",
  );
  expect(
    records.map((record) => [
      attribute(record, "exception.message"),
      record.severityNumber,
    ]),
  ).toEqual([
    ["ended the session", SeverityNumber.FATAL],
    ["caught", SeverityNumber.ERROR],
  ]);
});

test("exceptionAttributes adds attributes read from each uncaught error and rejection", async () => {
  const ids = new WeakMap<object, string>([]);
  const thrown = new Error("thrown");
  const rejected = new Error("rejected");
  ids.set(thrown, "id-1").set(rejected, "id-2");
  const module = await load();
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    replay: false,
    exceptionAttributes: (error) =>
      typeof error === "object" && error !== null
        ? { "app.error.id": ids.get(error) ?? "none" }
        : {},
  });
  await started(module);

  window.dispatchEvent(
    new ErrorEvent("error", {
      error: thrown,
      message: "thrown",
      cancelable: true,
    }),
  );
  window.dispatchEvent(
    new PromiseRejectionEvent("unhandledrejection", {
      promise: Promise.resolve(),
      reason: rejected,
    }),
  );
  await module.shutdown();

  const records = logRecords(await rumBodies("/otel/v1/logs")).filter(
    (record) => record.eventName === "exception",
  );
  expect(
    records.map((record) => [
      attribute(record, "exception.message"),
      attribute(record, "app.error.id"),
    ]),
  ).toEqual([
    ["thrown", "id-1"],
    ["rejected", "id-2"],
  ]);
});

test("an exceptionAttributes hook that throws leaves the exception attributes", async () => {
  const module = await load();
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    replay: false,
    exceptionAttributes: () => {
      throw new Error("hook broke");
    },
  });
  await started(module);

  window.dispatchEvent(
    new ErrorEvent("error", {
      error: new TypeError("thrown", { cause: new Error("root") }),
      message: "thrown",
    }),
  );
  await module.shutdown();

  const [record] = logRecords(await rumBodies("/otel/v1/logs")).filter(
    (r) => r.eventName === "exception",
  );
  expect(record && attribute(record, "exception.type")).toBe("TypeError");
  expect(record && attribute(record, "exception.message")).toBe("thrown");
  expect(record && attribute(record, "exception.stacktrace")).toContain(
    "Caused by: Error: root",
  );
});

test("an exceptionAttributes hook that returns a non-object adds nothing", async () => {
  const module = await load();
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    replay: false,
    exceptionAttributes: () => "abc" as unknown as Attributes,
  });
  await started(module);

  window.dispatchEvent(
    new ErrorEvent("error", {
      error: new TypeError("thrown"),
      message: "thrown",
    }),
  );
  await module.shutdown();

  const [record] = logRecords(await rumBodies("/otel/v1/logs")).filter(
    (r) => r.eventName === "exception",
  );
  expect(record && attribute(record, "exception.message")).toBe("thrown");
  expect(record && attribute(record, "0")).toBeUndefined();
});

test("captures no console calls with console false, and matches origins given as RegExp", async () => {
  const module = await load();
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    replay: false,
    console: false,
    traceOrigins: [/^https:\/\/example-api[.]clickhouse[.]com\//],
  });
  await started(module);

  // eslint-disable-next-line no-console -- The test checks that console calls are not captured.
  console.error("error-message");
  await fetch("https://example-api.clickhouse.com/users");
  await module.shutdown();

  expect(await rumBodies("/otel/v1/logs")).not.toContain("error-message");
  const request = requests.find(
    (r) => r.url === "https://example-api.clickhouse.com/users",
  );
  expect(new Headers(request?.init?.headers).get("traceparent")).not.toBeNull();
});

// What each instrumentation option's instrumentation sends, and to which signal
const INSTRUMENTATION_OUTPUT = {
  fetch: ["/otel/v1/traces", "/api/fetch-items"],
  xhr: ["/otel/v1/traces", "/api/xhr-items"],
  errors: ["/otel/v1/logs", "ResourceLoadError"],
  navigation: ["/otel/v1/logs", '"eventName":"browser.navigation"'],
  navigationTiming: [
    "/otel/v1/logs",
    '"eventName":"browser.navigation_timing"',
  ],
  resourceTiming: ["/otel/v1/logs", '"eventName":"browser.resource_timing"'],
  userAction: ["/otel/v1/logs", '"eventName":"browser.user_action.click"'],
  webVitals: ["/otel/v1/logs", '"eventName":"browser.web_vital"'],
  longTask: ["/otel/v1/traces", '"name":"longtask"'],
} as const;

async function causeEveryInstrumentation(): Promise<void> {
  await (await fetch("/api/fetch-items")).text();

  const request = new XMLHttpRequest();
  const loaded = new Promise((resolve) => {
    request.addEventListener("loadend", resolve);
  });
  request.open("GET", "/api/xhr-items");
  request.send();
  await loaded;

  document.body.click();

  const image = document.createElement("img");
  const failed = new Promise((resolve) => {
    image.addEventListener("error", resolve);
  });
  image.src = "/missing-image.png";
  document.body.append(image);
  await failed;
  image.remove();

  const longTaskEnd = performance.now() + 80;
  while (performance.now() < longTaskEnd) {
    Math.random();
  }

  await new Promise((resolve) => setTimeout(resolve, 100));
}

test.each(Object.keys(INSTRUMENTATION_OUTPUT))(
  "%s: false turns off only that instrumentation",
  async (option) => {
    const module = await load();
    module.init({
      endpoint: "/otel",
      serviceName: "web-app",
      replay: false,
      [option]: false,
    });
    await started(module);

    await causeEveryInstrumentation();
    await module.shutdown();

    for (const [name, [path, output]] of Object.entries(
      INSTRUMENTATION_OUTPUT,
    )) {
      const sent = await rumBodies(path);
      if (name === option) {
        expect(sent, name).not.toContain(output);
      } else {
        expect(sent, name).toContain(output);
      }
    }
  },
);

test("shutdown stops recording failed resource loads", async () => {
  const module = await load();
  module.init({ endpoint: "/otel", serviceName: "web-app", replay: false });
  await started(module);
  await module.shutdown();

  const records: ReadableLogRecord[] = [];
  logs.disable();
  logs.setGlobalLoggerProvider(
    new LoggerProvider({
      processors: [
        {
          onEmit: (record) => records.push(record),
          forceFlush: () => Promise.resolve(),
          shutdown: () => Promise.resolve(),
        },
      ],
    }),
  );
  const image = document.createElement("img");
  const failed = new Promise((resolve) => {
    image.addEventListener("error", resolve);
  });
  image.src = "/missing-after-shutdown.png";
  document.body.append(image);
  await failed;
  image.remove();
  recordException(new Error("after shutdown"));

  expect(records.map((record) => record.attributes["exception.type"])).toEqual([
    "Error",
  ]);
});

test("shutdown during start leaves nothing running", async () => {
  const module = await load();
  module.init({ endpoint: "/otel", serviceName: "web-app" });
  await module.shutdown();
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(module.getSessionId()).toBeNull();
  expect(requests).toEqual([]);
});

test("records the replay under the same session", async () => {
  const module = await load();
  module.init({ endpoint: "/otel", serviceName: "web-app" });
  const sessionId = await started(module);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await module.shutdown();

  const replay = await replayBodies();
  expect(replay.length).toBeGreaterThan(0);
  const json = replay[0];
  expect(json).toContain('"name":"rum.rr-web"');
  expect(json).toContain(
    '"key":"session.id","value":{"stringValue":"' + sessionId + '"}',
  );
});

test("records text and input values when masking is turned off, except rr-mask elements", async () => {
  document.body.innerHTML =
    '<p>visible-text</p><input value="typed-value"><span class="rr-mask">hidden-text</span>';
  const module = await load();
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    maskAllText: false,
    maskAllInputs: false,
  });

  await started(module);
  await new Promise((resolve) => setTimeout(resolve, 50));

  await module.shutdown();
  document.body.innerHTML = "";

  const json = (await replayBodies()).join("");

  expect(json).toContain("visible-text");
  expect(json).toContain("typed-value");
  expect(json).not.toContain("hidden-text");
});

test("records with the rrweb promised to it, which owns masking", async () => {
  document.body.innerHTML = "<p>app-masked-text</p>";
  const { record } = await import("@rrweb/record");
  let calls = 0;
  const given = Object.assign(
    (options: Parameters<RecordFunction>[0]) => {
      calls += 1;
      return record(options);
    },
    { takeFullSnapshot: record.takeFullSnapshot, mirror: record.mirror },
  );
  const module = await load();
  module.init({
    endpoint: "/otel",
    serviceName: "web-app",
    record: Promise.resolve(given),
  });

  await started(module);
  await new Promise((resolve) => setTimeout(resolve, 50));

  await module.shutdown();
  document.body.innerHTML = "";

  expect(calls).toBe(1);
  expect((await replayBodies()).join("")).toContain("app-masked-text");
});

test("pauseReplay before init sends no replay", async () => {
  const module = await load();
  module.pauseReplay();
  module.init({ endpoint: "/otel", serviceName: "web-app" });
  await started(module);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await module.shutdown();

  expect(await replayBodies()).toEqual([]);
});

test("starts nothing without an endpoint or a service name", async () => {
  const error = vi.spyOn(diag, "error");
  const module = await load();
  module.init({ endpoint: "", serviceName: "web-app" });
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(error).toHaveBeenCalledOnce();
  expect(module.getSessionId()).toBeNull();
  expect(requests).toEqual([]);
});

test("ignores a second init on the page, and an init after shutdown", async () => {
  const warnings = recordDiagWarnings();
  const first = await load();
  first.init({ endpoint: "/otel", serviceName: "web-app", replay: false });
  await started(first);
  const second = await load();
  second.init({ endpoint: "/otel", serviceName: "other" });
  await first.shutdown();
  expect(warnings).toEqual([
    ...UPSTREAM_EXPORT_WARNINGS,
    [
      "@clickhouse/clickstack-browser: init already ran on this page; this call is ignored",
    ],
  ]);

  Reflect.deleteProperty(
    globalThis,
    Symbol.for("@clickhouse/clickstack-browser"),
  );
  const third = await load();
  await third.shutdown();
  third.init({ endpoint: "/otel", serviceName: "web-app" });
  expect(third.getSessionId()).toBeNull();
});

test("keeps working when localStorage refuses to store the session", async () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  const module = await load();
  module.init({ endpoint: "/otel", serviceName: "web-app", replay: false });
  expect(await started(module)).toMatch(/^[0-9a-f]{32}$/);
});

test("startNewSession gives later telemetry a new session id", async () => {
  const module = await load();
  module.startNewSession();
  module.init({ endpoint: "/otel", serviceName: "web-app", replay: false });
  const first = await started(module);

  module.startNewSession();
  const second = module.getSessionId();

  expect(second).toMatch(/^[0-9a-f]{32}$/);
  expect(second).not.toBe(first);
  expect(storedSessionId()).toBe(second);

  await (await fetch("/api/items")).text();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await module.shutdown();

  expect(await rumBodies("/otel/v1/traces")).toContain(
    '"key":"session.id","value":{"stringValue":"' + (second ?? "") + '"}',
  );
});

test("without upstream's resetSession, startNewSession clears the stored session and warns", async () => {
  const prototype = SessionManager.prototype as unknown as object;
  const resetSession = Object.getOwnPropertyDescriptor(
    prototype,
    "resetSession",
  );
  const module = await load();

  module.init({ endpoint: "/otel", serviceName: "web-app", replay: false });
  const first = await started(module);

  const warn = vi.spyOn(diag, "warn");
  Reflect.deleteProperty(prototype, "resetSession");
  try {
    module.startNewSession();
  } finally {
    if (resetSession) {
      Object.defineProperty(prototype, "resetSession", resetSession);
    }
  }

  expect(module.getSessionId()).toBe(first);
  expect(storedSessionId()).toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
});

test("a session older than 4 hours by the clock ends on the next input, though its timer stood still during sleep", async () => {
  document.body.innerHTML = "<button>Save</button>";
  const module = await load();
  module.init({ endpoint: "/otel", serviceName: "web-app" });
  const first = await started(module);
  await new Promise((resolve) => setTimeout(resolve, 50));

  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 60 * 60 * 1000 });
  try {
    // A page change after the cap stops rrweb before the user returns
    document.body.append(document.createElement("p"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (let clicks = 0; clicks < 2; clicks += 1) {
      document.querySelector("button")?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const second = module.getSessionId();
    expect(second).not.toBe(first);

    await module.shutdown();
    const types = logRecords((await replayBodies()).join("\n"))
      .filter((record) => attribute(record, "session.id") === second)
      .map((record) => {
        const { body } = record as { body?: { stringValue: string } };
        return (JSON.parse(body?.stringValue ?? "") as { type: number }).type;
      });
    expect(types.slice(0, 2)).toEqual([4, 2]);
  } finally {
    vi.useRealTimers();
    document.body.innerHTML = "";
  }
});
