import { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { ATTR_DB_SYSTEM_NAME, ATTR_HTTP_REQUEST_METHOD, ATTR_HTTP_RESPONSE_STATUS_CODE, ATTR_HTTP_ROUTE, ATTR_URL_FULL } from "@opentelemetry/semantic-conventions";
import { SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME, SEMANTIC_ATTRIBUTE_SENTRY_OP, SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN, SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE, SPAN_STATUS_ERROR, SPAN_STATUS_OK, addChildSpanToSpan, captureEvent, convertSpanLinksForEnvelope, debounce, getCapturedScopesOnSpan, getClient, getDefaultCurrentScope, getDefaultIsolationScope, getDynamicSamplingContextFromSpan, getSanitizedUrlString, getSpanStatusFromHttpCode, getStatusMessage, logSpanEnd, logSpanStart, parseUrl, setCapturedScopesOnSpan, spanTimeInputToSeconds, stripUrlQueryAndFragment, timedEventsToMeasurements } from "@sentry/core";
// src/sentry/sentry-types.ts
/** @internal */
function sentrySpan(span) {
	return span;
}
/** @internal */
function sentryLinks(links) {
	return links;
}
/** @internal */
function sentryEvents(events) {
	return events;
}
/** @internal */
function sentryAttributes(attributes) {
	return attributes;
}
const SOURCES = [
	"custom",
	"url",
	"route",
	"view",
	"component",
	"task"
];
/** @internal */
function isTransactionSource(value) {
	return typeof value === "string" && SOURCES.includes(value);
}
/** @internal */
function isSpanOrigin(value) {
	return typeof value === "string" && /^(?:manual|auto)(?:\.|$)/.test(value);
}
// src/sentry/describe.ts
/*! Derived from sentry-javascript, MIT License, Copyright (c) 2019 Functional Software, Inc. dba Sentry. See NOTICE. */
/** @internal */
const SENTRY_SOURCE = "sentry.segment.name.source";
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
const GRPC_STATUS = {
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
	"16": "unauthenticated"
};
/**
* What Sentry shows for an OpenTelemetry span: the op, name and name source it infers from the
* span's HTTP, database, RPC, messaging or FaaS attributes, as `@sentry/opentelemetry` 10 did.
*
* @internal
*/
function describe(span) {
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
			...span.kind === SpanKind.INTERNAL ? {} : { "otel.kind": SpanKind[span.kind] },
			...attributes[HTTP_STATUS_CODE] ? { [ATTR_HTTP_RESPONSE_STATUS_CODE]: attributes[HTTP_STATUS_CODE] } : {},
			...url && {
				url: url.sanitized,
				...url.query && { "http.query": url.query.slice(1) },
				...url.fragment && { "http.fragment": url.fragment.slice(1) }
			}
		}
	};
}
function infer({ name, kind, attributes }) {
	const httpMethod = firstText(attributes, ATTR_HTTP_REQUEST_METHOD, HTTP_METHOD);
	if (httpMethod) return describeHttp(name, kind, attributes, httpMethod);
	const dbSystem = firstText(attributes, ATTR_DB_SYSTEM_NAME, DB_SYSTEM);
	const isCache = text(attributes[SEMANTIC_ATTRIBUTE_SENTRY_OP])?.startsWith("cache.");
	if (dbSystem && !isCache) return describeDb(name, attributes);
	const customOrRoute = attributes["sentry.segment.name.source"] === "custom" ? "custom" : "route";
	if (attributes[RPC_SERVICE]) return {
		...userName(name, attributes, "route"),
		op: "rpc"
	};
	if (attributes[MESSAGING_SYSTEM]) return {
		...userName(name, attributes, customOrRoute),
		op: "message"
	};
	const faasTrigger = text(attributes[FAAS_TRIGGER]);
	if (faasTrigger) return {
		...userName(name, attributes, customOrRoute),
		op: faasTrigger
	};
	return {
		op: void 0,
		description: name,
		source: "custom"
	};
}
function describeDb(name, attributes) {
	const customName = attributes[SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME];
	if (typeof customName === "string") return {
		op: "db",
		description: customName,
		source: ownSource(attributes) ?? "custom"
	};
	if (attributes["sentry.segment.name.source"] === "custom") return {
		op: "db",
		description: name,
		source: "custom"
	};
	return {
		op: "db",
		description: text(attributes[DB_STATEMENT]) ?? name,
		source: "task"
	};
}
function describeHttp(name, kind, attributes, method) {
	const op = [
		"http",
		...kind === SpanKind.CLIENT ? ["client"] : [],
		...kind === SpanKind.SERVER ? ["server"] : [],
		...attributes["sentry.http.prefetch"] ? ["prefetch"] : []
	].join(".");
	const { urlPath, url, hasRoute } = httpPath(attributes, kind);
	if (urlPath === void 0) return {
		...userName(name, attributes),
		op
	};
	const graphql = attributes[GRAPHQL_OPERATION];
	const base = `${method} ${urlPath}`;
	const inferredDescription = graphql ? `${base} (${graphqlOperations(graphql)})` : base;
	const isClientOrServer = kind === SpanKind.CLIENT || kind === SpanKind.SERVER;
	const origin = text(attributes[SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]) ?? "manual";
	return {
		...attributes["sentry.segment.name.source"] !== "custom" && attributes[SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME] == null && (isClientOrServer || origin.startsWith("auto")) ? {
			description: inferredDescription,
			source: hasRoute || urlPath === "/" ? "route" : "url"
		} : userName(name, attributes),
		op,
		data: { ...url && {
			url: url.sanitized,
			...url.query && { "http.query": url.query },
			...url.fragment && { "http.fragment": url.fragment }
		} }
	};
}
function graphqlOperations(attribute) {
	if (!Array.isArray(attribute)) return String(attribute);
	const sorted = attribute.map(String).sort();
	return sorted.length <= 5 ? sorted.join(", ") : `${sorted.slice(0, 5).join(", ")}, +${String(sorted.length - 5)}`;
}
function requestUrl(full) {
	if (full === void 0) return void 0;
	const parsed = parseUrl(full);
	return {
		sanitized: getSanitizedUrlString(parsed),
		query: text(parsed.search),
		fragment: text(parsed.hash)
	};
}
function httpPath(attributes, kind) {
	const target = attributes[HTTP_TARGET];
	const route = attributes[ATTR_HTTP_ROUTE];
	const url = requestUrl(firstText(attributes, HTTP_URL, ATTR_URL_FULL));
	if (typeof route === "string") return {
		urlPath: route,
		url,
		hasRoute: true
	};
	if (kind === SpanKind.SERVER && typeof target === "string") return {
		urlPath: stripUrlQueryAndFragment(target),
		url,
		hasRoute: false
	};
	if (url) return {
		urlPath: url.sanitized,
		url,
		hasRoute: false
	};
	if (typeof target === "string") return {
		urlPath: stripUrlQueryAndFragment(target),
		url,
		hasRoute: false
	};
	return {
		urlPath: void 0,
		url,
		hasRoute: false
	};
}
function userName(name, attributes, fallbackSource = "custom") {
	const source = ownSource(attributes) ?? fallbackSource;
	const customName = attributes[SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME];
	return {
		description: typeof customName === "string" && customName ? customName : name,
		source
	};
}
/**
* The Sentry status of a span: its own status when set, else one inferred from an HTTP or gRPC
* status code.
*
* @internal
*/
function sentryStatus({ status, attributes }) {
	if (status.code === SpanStatusCode.OK) return { code: SPAN_STATUS_OK };
	if (status.code === SpanStatusCode.ERROR) {
		const inferred = status.message === void 0 ? statusFromCodes(attributes) : void 0;
		if (inferred) return inferred;
		const message = status.message;
		return {
			code: SPAN_STATUS_ERROR,
			message: message && Object.values(GRPC_STATUS).includes(message) ? message : "internal_error"
		};
	}
	return statusFromCodes(attributes) ?? { code: SPAN_STATUS_OK };
}
function statusFromCodes(attributes) {
	const httpCode = httpStatusCode(attributes[ATTR_HTTP_RESPONSE_STATUS_CODE]) ?? httpStatusCode(attributes[HTTP_STATUS_CODE]);
	if (httpCode !== void 0) return getSpanStatusFromHttpCode(httpCode);
	const grpc = attributes[RPC_GRPC_STATUS_CODE];
	if (typeof grpc === "string") return {
		code: SPAN_STATUS_ERROR,
		message: GRPC_STATUS[grpc] ?? "unknown_error"
	};
}
function ownSource(attributes) {
	const source = attributes[SENTRY_SOURCE];
	return isTransactionSource(source) ? source : void 0;
}
function httpStatusCode(value) {
	if (typeof value === "number" && value !== 0) return value;
	return typeof value === "string" && value !== "" ? parseInt(value, 10) : void 0;
}
function firstText(attributes, ...keys) {
	return keys.map((key) => text(attributes[key])).find((value) => value !== void 0);
}
function text(value) {
	return typeof value === "string" && value !== "" ? value : void 0;
}
// src/sentry/transaction.ts
/*! Derived from sentry-javascript, MIT License, Copyright (c) 2019 Functional Software, Inc. dba Sentry. See NOTICE. */
const MAX_SPAN_COUNT = 1e3;
/**
* A Sentry transaction for an ended root span and the ended spans under it.
*
* @param parentSent - The root has a local parent that an earlier transaction already sent.
* @internal
*/
function toTransaction(root, descendants, parentSent) {
	const { op, description, data, origin, source } = describe(root);
	const sampleRate = root.attributes[SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE];
	const attributes = {
		[SENTRY_SOURCE]: source,
		[SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE]: sampleRate,
		[SEMANTIC_ATTRIBUTE_SENTRY_OP]: op,
		[SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: origin,
		...data,
		...withoutCarriers(root.attributes),
		...parentSent && { "sentry.parent_span_already_sent": true }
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
				...op !== void 0 && { op },
				origin,
				status: getStatusMessage(sentryStatus(root)),
				...linksOf(root)
			},
			otel: { resource: root.resource.attributes },
			...typeof statusCode === "number" && { response: { status_code: statusCode } }
		},
		spans: spans.length > MAX_SPAN_COUNT ? spans.sort((a, b) => a.start_timestamp - b.start_timestamp).slice(0, MAX_SPAN_COUNT) : spans,
		...measurementsOf(root),
		sdkProcessingMetadata: {
			...scopes.scope && { capturedSpanScope: scopes.scope },
			...scopes.isolationScope && { capturedSpanIsolationScope: scopes.isolationScope },
			...typeof sampleRate === "number" && { sampleRate },
			dynamicSamplingContext: getDynamicSamplingContextFromSpan(sentrySpan(root))
		}
	};
}
function toSpanJson(span) {
	const { op, description, data, origin } = describe(span);
	const { traceId, spanId } = span.spanContext();
	return {
		trace_id: traceId,
		span_id: spanId,
		...parentSpanId(span),
		description,
		...op !== void 0 && { op },
		origin,
		data: sentryAttributes({
			[SEMANTIC_ATTRIBUTE_SENTRY_ORIGIN]: origin,
			[SEMANTIC_ATTRIBUTE_SENTRY_OP]: op,
			...withoutCarriers(span.attributes),
			...data
		}),
		start_timestamp: spanTimeInputToSeconds(span.startTime),
		timestamp: spanTimeInputToSeconds(span.endTime),
		status: getStatusMessage(sentryStatus(span)),
		...measurementsOf(span),
		...linksOf(span)
	};
}
function linksOf(span) {
	const links = convertSpanLinksForEnvelope(sentryLinks(span.links));
	return links ? { links } : {};
}
function measurementsOf(span) {
	const measurements = timedEventsToMeasurements(sentryEvents(span.events));
	return measurements && Object.keys(measurements).length > 0 ? { measurements } : {};
}
function parentSpanId(span) {
	const parent = span.parentSpanContext;
	return parent ? { parent_span_id: parent.spanId } : {};
}
const CARRIERS = [SEMANTIC_ATTRIBUTE_SENTRY_SAMPLE_RATE, SEMANTIC_ATTRIBUTE_SENTRY_CUSTOM_SPAN_NAME];
function withoutCarriers(attributes) {
	return Object.fromEntries(Object.entries(attributes).filter(([key]) => !CARRIERS.includes(key)));
}
// src/sentry/span-processor.ts
/*! Derived from sentry-javascript, MIT License, Copyright (c) 2019 Functional Software, Inc. dba Sentry. See NOTICE. */
const PENDING_MS = 3e5;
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
var SentrySpanProcessor = class {
	#pending = /* @__PURE__ */ new Map();
	#sent = /* @__PURE__ */ new Map();
	#flushSoon = debounce(() => {
		this.#flush();
	}, 1, { maxWait: 100 });
	onStart(span, parentContext) {
		const started = sentrySpan(span);
		const parent = trace.getSpan(parentContext);
		if (parent && !parent.spanContext().isRemote) addChildSpanToSpan(sentrySpan(parent), started);
		if (parentContext === ROOT_CONTEXT) setCapturedScopesOnSpan(started, getDefaultCurrentScope(), getDefaultIsolationScope());
		logSpanStart(started);
		getClient()?.emit("spanStart", started);
	}
	onEnd(span) {
		const ended = sentrySpan(span);
		logSpanEnd(ended);
		getClient()?.emit("spanEnd", ended);
		this.#pending.set(span, Date.now());
		const parentId = localParentId(span);
		if (parentId === void 0 || this.#sent.has(parentId)) this.#flushSoon();
	}
	forceFlush() {
		this.#flush();
		return Promise.resolve();
	}
	shutdown() {
		this.#flushSoon.cancel();
		this.#pending.clear();
		this.#sent.clear();
		return Promise.resolve();
	}
	#flush() {
		this.#flushSoon.cancel();
		const now = Date.now();
		for (const [spanId, expires] of this.#sent) if (expires <= now) this.#sent.delete(spanId);
		for (const [span, ended] of this.#pending) if (ended <= now - PENDING_MS) this.#pending.delete(span);
		const children = /* @__PURE__ */ new Map();
		for (const span of this.#pending.keys()) {
			const parentId = localParentId(span);
			if (parentId === void 0) continue;
			const siblings = children.get(parentId);
			if (siblings) siblings.push(span);
			else children.set(parentId, [span]);
		}
		const descendants = (span) => (children.get(span.spanContext().spanId) ?? []).flatMap((child) => [child, ...descendants(child)]);
		const roots = [...this.#pending.keys()].filter((span) => {
			const parentId = localParentId(span);
			return parentId === void 0 || this.#sent.has(parentId);
		});
		for (const root of roots) {
			const sent = [root, ...descendants(root)];
			captureEvent(toTransaction(root, sent.slice(1), localParentId(root) !== void 0));
			for (const span of sent) {
				this.#pending.delete(span);
				this.#sent.set(span.spanContext().spanId, now + PENDING_MS);
			}
		}
	}
};
function localParentId(span) {
	const parent = span.parentSpanContext;
	return parent && !parent.isRemote ? parent.spanId : void 0;
}
export { SentrySpanProcessor };

//# sourceMappingURL=sentry.js.map