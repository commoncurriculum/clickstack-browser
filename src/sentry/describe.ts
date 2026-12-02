/*! Derived from sentry-javascript, MIT License, Copyright (c) 2019 Functional Software, Inc. dba Sentry. See NOTICE. */
import { SpanKind, SpanStatusCode, type Attributes } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import {
  ATTR_DB_SYSTEM_NAME,
  ATTR_HTTP_REQUEST_METHOD,
  ATTR_HTTP_RESPONSE_STATUS_CODE,
  ATTR_HTTP_ROUTE,
  ATTR_URL_FULL,
} from "@opentelemetry/semantic-conventions";
import {
  getSanitizedUrlString,
  getSpanStatusFromHttpCode,
  parseUrl,
  SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME,
  SEMANTIC_ATTRIBUTE_SENTRY_OP,
  SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN,
  SPAN_STATUS_ERROR,
  SPAN_STATUS_OK,
  stripUrlQueryAndFragment,
  type SpanOrigin,
  type SpanStatus,
  type TransactionSource,
} from "@sentry/core";
import { isSpanOrigin, isTransactionSource } from "./sentry-types.ts";

/** @internal */
export const SENTRY_SOURCE = "sentry.segment.name.source";

const HTTP_URL = "http.url";
const HTTP_METHOD = "http.method";
const HTTP_TARGET = "http.target";
const HTTP_STATUS_CODE = "http.status_code";
const DB_SYSTEM = "db.system";
const DB_STATEMENT = "db.statement";
const RPC_SERVICE = "rpc.service";
const RPC_GRPC_STATUS_CODE = "rpc.grpc.status_code";
const MESSAGING_SYSTEM = "messaging.system";
const FAAS_TRIGGER = "faas.trigger";
const GRAPHQL_OPERATION = "sentry.graphql.operation";

const GRPC_STATUS: Record<string, string> = {
  "1": "cancelled",
  "2": "unknown_error",
  "3": "invalid_argument",
  "4": "deadline_exceeded",
  "5": "not_found",
  "6": "already_exists",
  "7": "permission_denied",
  "8": "resource_exhausted",
  "9": "failed_precondition",
  "10": "aborted",
  "11": "out_of_range",
  "12": "unimplemented",
  "13": "internal_error",
  "14": "unavailable",
  "15": "data_loss",
  "16": "unauthenticated",
};

/** @internal */
export interface SpanDescription {
  op: string | undefined;
  description: string;
  source: TransactionSource;
  origin: SpanOrigin;
  data: Attributes;
}

interface Inferred {
  op?: string | undefined;
  description: string;
  source: TransactionSource;
  data?: Attributes;
}

/**
 * What Sentry shows for an OpenTelemetry span: the op, name and name source it infers from the
 * span's HTTP, database, RPC, messaging or FaaS attributes, as `@sentry/opentelemetry` 10 did.
 *
 * @internal
 */
export function describe(span: ReadableSpan): SpanDescription {
  const { attributes } = span;
  const inferred = infer(span);
  const url = requestUrl(firstText(attributes, ATTR_URL_FULL, HTTP_URL));
  const origin = attributes[SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN];

  return {
    op: text(attributes[SEMANTIC_ATTRIBUTE_SENTRY_OP]) ?? inferred.op,
    description: inferred.description,
    source: ownSource(attributes) ?? inferred.source,
    origin: isSpanOrigin(origin) ? origin : "manual",
    data: {
      ...inferred.data,
      ...(span.kind === SpanKind.INTERNAL
        ? {}
        : { "otel.kind": SpanKind[span.kind] }),
      ...(attributes[HTTP_STATUS_CODE]
        ? { [ATTR_HTTP_RESPONSE_STATUS_CODE]: attributes[HTTP_STATUS_CODE] }
        : {}),
      ...(url && {
        url: url.sanitized,
        ...(url.query && { "http.query": url.query.slice(1) }),
        ...(url.fragment && { "http.fragment": url.fragment.slice(1) }),
      }),
    },
  };
}

function infer({ name, kind, attributes }: ReadableSpan): Inferred {
  const httpMethod = firstText(
    attributes,
    ATTR_HTTP_REQUEST_METHOD,
    HTTP_METHOD,
  );
  if (httpMethod) {
    return describeHttp(name, kind, attributes, httpMethod);
  }

  const dbSystem = firstText(attributes, ATTR_DB_SYSTEM_NAME, DB_SYSTEM);
  const isCache = text(attributes[SEMANTIC_ATTRIBUTE_SENTRY_OP])?.startsWith(
    "cache.",
  );
  if (dbSystem && !isCache) {
    return describeDb(name, attributes);
  }

  const customOrRoute =
    attributes[SENTRY_SOURCE] === "custom" ? "custom" : "route";

  if (attributes[RPC_SERVICE]) {
    return { ...userName(name, attributes, "route"), op: "rpc" };
  }
  if (attributes[MESSAGING_SYSTEM]) {
    return { ...userName(name, attributes, customOrRoute), op: "message" };
  }
  const faasTrigger = text(attributes[FAAS_TRIGGER]);
  if (faasTrigger) {
    return { ...userName(name, attributes, customOrRoute), op: faasTrigger };
  }

  return { op: undefined, description: name, source: "custom" };
}

function describeDb(name: string, attributes: Attributes): Inferred {
  const customName = attributes[SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME];
  if (typeof customName === "string") {
    return {
      op: "db",
      description: customName,
      source: ownSource(attributes) ?? "custom",
    };
  }
  if (attributes[SENTRY_SOURCE] === "custom") {
    return { op: "db", description: name, source: "custom" };
  }
  return {
    op: "db",
    description: text(attributes[DB_STATEMENT]) ?? name,
    source: "task",
  };
}

function describeHttp(
  name: string,
  kind: SpanKind,
  attributes: Attributes,
  method: string,
): Inferred {
  const op = [
    "http",
    ...(kind === SpanKind.CLIENT ? ["client"] : []),
    ...(kind === SpanKind.SERVER ? ["server"] : []),
    ...(attributes["sentry.http.prefetch"] ? ["prefetch"] : []),
  ].join(".");

  const { urlPath, url, hasRoute } = httpPath(attributes, kind);
  if (urlPath === undefined) {
    return { ...userName(name, attributes), op };
  }

  const graphql = attributes[GRAPHQL_OPERATION];
  const base = `${method} ${urlPath}`;
  const inferredDescription = graphql
    ? `${base} (${graphqlOperations(graphql)})`
    : base;
  const isClientOrServer = kind === SpanKind.CLIENT || kind === SpanKind.SERVER;
  const origin = text(attributes[SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]) ?? "manual";
  const useInferred =
    attributes[SENTRY_SOURCE] !== "custom" &&
    attributes[SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME] == null &&
    (isClientOrServer || origin.startsWith("auto"));

  return {
    ...(useInferred
      ? {
          description: inferredDescription,
          source: hasRoute || urlPath === "/" ? "route" : "url",
        }
      : userName(name, attributes)),
    op,
    data: {
      ...(url && {
        url: url.sanitized,
        ...(url.query && { "http.query": url.query }),
        ...(url.fragment && { "http.fragment": url.fragment }),
      }),
    },
  };
}

function graphqlOperations(attribute: unknown): string {
  if (!Array.isArray(attribute)) return String(attribute);
  const sorted = attribute.map(String).sort();
  return sorted.length <= 5
    ? sorted.join(", ")
    : `${sorted.slice(0, 5).join(", ")}, +${String(sorted.length - 5)}`;
}

interface RequestUrl {
  sanitized: string;
  query: string | undefined;
  fragment: string | undefined;
}

function requestUrl(full: string | undefined): RequestUrl | undefined {
  if (full === undefined) return undefined;
  const parsed = parseUrl(full);
  return {
    sanitized: getSanitizedUrlString(parsed),
    query: text(parsed.search),
    fragment: text(parsed.hash),
  };
}

function httpPath(
  attributes: Attributes,
  kind: SpanKind,
): {
  urlPath: string | undefined;
  url: RequestUrl | undefined;
  hasRoute: boolean;
} {
  const target = attributes[HTTP_TARGET];
  const route = attributes[ATTR_HTTP_ROUTE];
  const url = requestUrl(firstText(attributes, HTTP_URL, ATTR_URL_FULL));

  if (typeof route === "string") return { urlPath: route, url, hasRoute: true };
  if (kind === SpanKind.SERVER && typeof target === "string") {
    return { urlPath: stripUrlQueryAndFragment(target), url, hasRoute: false };
  }
  if (url) return { urlPath: url.sanitized, url, hasRoute: false };
  if (typeof target === "string") {
    return { urlPath: stripUrlQueryAndFragment(target), url, hasRoute: false };
  }
  return { urlPath: undefined, url, hasRoute: false };
}

function userName(
  name: string,
  attributes: Attributes,
  fallbackSource: TransactionSource = "custom",
): { description: string; source: TransactionSource } {
  const source = ownSource(attributes) ?? fallbackSource;
  const customName = attributes[SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME];
  return {
    description:
      typeof customName === "string" && customName ? customName : name,
    source,
  };
}

/**
 * The Sentry status of a span: its own status when set, else one inferred from an HTTP or gRPC
 * status code.
 *
 * @internal
 */
export function sentryStatus({ status, attributes }: ReadableSpan): SpanStatus {
  if (status.code === SpanStatusCode.OK) return { code: SPAN_STATUS_OK };
  if (status.code === SpanStatusCode.ERROR) {
    const inferred =
      status.message === undefined ? statusFromCodes(attributes) : undefined;
    if (inferred) return inferred;
    const message = status.message;
    return {
      code: SPAN_STATUS_ERROR,
      message:
        message && Object.values(GRPC_STATUS).includes(message)
          ? message
          : "internal_error",
    };
  }
  return statusFromCodes(attributes) ?? { code: SPAN_STATUS_OK };
}

function statusFromCodes(attributes: Attributes): SpanStatus | undefined {
  const httpCode =
    httpStatusCode(attributes[ATTR_HTTP_RESPONSE_STATUS_CODE]) ??
    httpStatusCode(attributes[HTTP_STATUS_CODE]);
  if (httpCode !== undefined) return getSpanStatusFromHttpCode(httpCode);

  const grpc = attributes[RPC_GRPC_STATUS_CODE];
  if (typeof grpc === "string") {
    return {
      code: SPAN_STATUS_ERROR,
      message: GRPC_STATUS[grpc] ?? "unknown_error",
    };
  }
  return undefined;
}

function ownSource(attributes: Attributes): TransactionSource | undefined {
  const source = attributes[SENTRY_SOURCE];
  return isTransactionSource(source) ? source : undefined;
}

function httpStatusCode(value: unknown): number | undefined {
  if (typeof value === "number" && value !== 0) return value;
  return typeof value === "string" && value !== ""
    ? parseInt(value, 10)
    : undefined;
}

function firstText(
  attributes: Attributes,
  ...keys: string[]
): string | undefined {
  return keys
    .map((key) => text(attributes[key]))
    .find((value) => value !== undefined);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}
