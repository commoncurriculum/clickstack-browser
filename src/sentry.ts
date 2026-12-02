/**
 * Sends the page's OpenTelemetry spans to Sentry, for apps that report errors to Sentry with
 * `@sentry/browser` 11.
 *
 * @packageDocumentation
 */

export { SentrySpanProcessor } from "./sentry/span-processor.ts";
