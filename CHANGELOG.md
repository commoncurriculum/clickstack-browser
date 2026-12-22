# Changelog

## Unreleased

### Added

- `SentrySpanProcessor` from `@clickhouse/clickstack-browser/sentry`: sends spans to Sentry as
  transactions through `@sentry/browser` 11, as `SentrySpanProcessor` of `@sentry/opentelemetry` 10
  did ([Sentry](README.md#sentry)). `@sentry/core` 11 is an optional peer dependency.

### Fixed

- A session ends 4 hours after it started even if the computer slept in between. The timer that ends
  it stands still during sleep while replay stops by the clock, so replay stayed off for as long as
  the computer had slept.
- `ignoreUrls` also applies to failed resource loads: a `ResourceLoadError` is no longer recorded
  for a URL it matches, so a page that ignores other origins no longer records the ad and analytics
  scripts that blockers stop.
- Replay no longer records fonts embedded in CSS as data URLs with a font MIME type, as
  [Privacy](README.md#privacy) says of web fonts. A page or extension that embeds fonts sent them
  in every snapshot, where they took about a third of the compressed replay.

## 2.0.0

### Upgrade notes

- The 2.x line supports OpenTelemetry JS 3.x: `@opentelemetry/api` `>=1.10.0 <1.11.0` and
  `@opentelemetry/browser-sdk` `^0.9.1`. Keep a single copy of `@opentelemetry/api` at 1.10.x.
  Stay on 1.x for OpenTelemetry JS 2.x.
- `logs` and `SeverityNumber` come from `@opentelemetry/api` instead of
  `@opentelemetry/api-logs`. The `severityNumber` option of `recordException` takes
  `@opentelemetry/api`'s `SeverityNumber`; the enum from `@opentelemetry/api-logs` no longer type
  checks.
- `init` logs two upstream warnings when it starts, `Export configuration URL is missing`, one for
  logs and one for traces. The browser SDK warns whenever a signal's own processors export.

### Added

- `record` option of `init` and `startReplay`: an rrweb the app runs itself, in place of the
  package's own, for example to share one recording with another tool. It owns masking, so
  `maskAllText` and `maskAllInputs` can't be given beside it. `init` also takes a promise of one.
- `ignoreUrls` option: fetch, XHR and resource timing record nothing for these requests, such as
  long polling. A string must equal the full URL, and a RegExp is matched against it.
- `sessionIdGenerator` and `sessionStore` options: upstream's session id generator and store, in
  place of a random id kept in `localStorage`, for example to use the app's own session id.
- `spanProcessors` option: further span processors, such as one that copies ended spans to another
  tool. They run after this package's processors and before the exporter.
- `interactions` option and `startInteraction`: an interaction span on each click and submit, or
  started by the app, that spans started with no active span join, such as after an `await`. It
  ends 1 s after its last span ends, or after 30 s, like Sentry's idle spans.
- `fetch`, `xhr`, `errors`, `navigation`, `navigationTiming`, `resourceTiming`, `userAction`,
  `webVitals` and `longTask` options: `false` turns that instrumentation off, like `replay` and
  `console`.

### Changed

- `init` loads the replay recorder (rrweb) only when replay is on, so with `replay: false` the
  page no longer downloads it, about 25 kB gzipped. Bundlers put it in a chunk of its own; the
  IIFE build still includes it.

## 1.2.1

### Fixed

- A replay could fail to show a page in ClickStack after an earlier page in the same session was
  left before its large snapshot was fully sent. ClickStack reported
  `SyntaxError: Unexpected non-whitespace character after JSON`. Replay event numbers no longer
  restart at 1 on every page load, so ClickStack no longer joins a leftover piece of an earlier
  page's snapshot into a later event, across tabs too.
- Browsers without `CompressionStream` (Safari before 16.4, Firefox before 113) sent no telemetry
  since 1.2.0, and no replay before it. They now send uncompressed OTLP/JSON.

## 1.2.0

### Upgrade notes

- Traces and logs are now sent gzip-compressed, like replay. A collector on another origin must
  allow the `Content-Encoding` request header, or the browser blocks every export. With the
  OpenTelemetry Collector, set `cors.allowed_headers` to `["*"]`, or list `content-type`,
  `content-encoding` and, if you set `apiKey`, `authorization`. ClickStack's collector already
  allows all headers.
- A proxy in front of the collector must forward the request body and its `Content-Encoding`
  header unchanged.

### Changed

- Logs and replay are sent every 5 seconds, like spans, instead of every second. Active pages send
  fewer requests, and logs and replay arrive up to 5 seconds later. A page with a large replay
  snapshot that is left within 5 seconds can lose its replay.
- Failed trace and log exports are no longer retried, like replay. Each exporter logs one warning.

### Fixed

- With `init`, traces and logs were lost when the user left soon after a burst of activity, such
  as a page load with many requests. Batches now hold at most 64 records and use `keepalive` only
  while the page is hidden, so the last batch fits in what a closing page can still send. That is
  about 64 KiB for traces, logs and replay together, so some loss on leaving is still possible.
- Replay requests now give up after 10 seconds, like trace and log requests. A collector that
  never answered could stop replay and, with a same-origin endpoint, block the page's own requests.
- Replay requests no longer show as failed in DevTools.

## 1.1.0

### Added

- `resourceAttributes` option: further resource attributes for all telemetry, replay records
  included.
- `tracesEndpoint` and `logsEndpoint` options: full URLs that replace the URL built from
  `endpoint` for one signal. `endpoint` is not needed when both are set.
- `setAttributes()`: attributes for every later span and log record, such as a tenant or a plan.
- `init` warns about unknown options, such as those of `@hyperdx/browser`.

### Fixed

- An `init` call without a valid endpoint or service name no longer blocks a later valid call.
- An `endpoint` that already ends with `/v1/traces` or `/v1/logs` no longer gets the path twice.

## 1.0.0

First release of `@clickhouse/clickstack-browser`, browser RUM and session replay for ClickStack on
the upstream OpenTelemetry browser SDK. It replaces `@hyperdx/browser`; see the
[migration guide](docs/migration.md).

- `init` starts the OpenTelemetry browser SDK with sessions and the fetch, XHR, errors, navigation,
  user action, web vitals, navigation timing, resource timing, long task and console
  instrumentations, plus failed resource loads, and records a session replay with all text and
  form values masked by default.
- `startReplay` records the replay for apps that set up the upstream SDK themselves.
- `setUser`, `getSessionId`, `startNewSession`, `recordException`, `pauseReplay`, `resumeReplay`
  and `shutdown`.
- A script-tag build that defines the `ClickStack` global.
- The 1.x line supports OpenTelemetry JS 2.x: `@opentelemetry/api` 1.9 and
  `@opentelemetry/browser-sdk` 0.6.
