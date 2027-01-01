# otel-utils-fastify

Fastify integration for `@devopsplaybook.io/otel-utils`. Automatically creates and manages OpenTelemetry spans for HTTP requests via Fastify lifecycle hooks.

## Installation

```bash
npm install @devopsplaybook.io/otel-utils-fastify
```

Peer dependencies that must be installed and configured in the consuming project:

| Peer dependency                 | Version   |
| ------------------------------- | --------- |
| `@devopsplaybook.io/otel-utils` | `^1.28.0` |
| `fastify`                       | `^5.0.0`  |

Requires Node.js >= 22.

## Usage

```typescript
import {
  StandardLogger,
  StandardMeter,
  StandardTracer,
} from "@devopsplaybook.io/otel-utils";
import {
  OTelRequestContext,
  OTelRequestSpan,
  StandardTracerFastifyRegisterHooks,
} from "@devopsplaybook.io/otel-utils-fastify";
import { context } from "@opentelemetry/api";
import Fastify from "fastify";

const config = {/* ... ConfigOTelInterface ... */};

const tracer = new StandardTracer(config);
const meter = new StandardMeter(config);
const logger = new StandardLogger();
logger.initOTel(config);

const fastify = Fastify();

// Register hooks once at startup, at the root of the Fastify instance
StandardTracerFastifyRegisterHooks(fastify, tracer, logger, {
  // A string or an array of prefixes: rootApiPath: ["/api", "/v2"]
  rootApiPath: "/api",
  ignoreList: ["GET-/api/health"],
  ignoreListPrefix: ["GET-/api/public/"],
  ignoreListSuffix: ["/metrics", "/health"],
  // Optional: fixed server.address / server.port instead of the Host header
  // serverAddress: { address: "api.internal", port: 8443 },
  // Optional: exclude specific route templates/methods from tracing
  // excludeRoutes: [{ route: "/api/health", method: "GET" }],
  // Optional: record the http.server.request.duration histogram
  standardMeter: meter,
  // Optional: export the exact semconv metric name
  // `http.server.request.duration` instead of `<SERVICE_ID>.…`
  unprefixedMetricName: true,
  // Optional: emit current OTel HTTP semconv span names
  // (`GET /api/files/:id`); the default "legacy" format is unchanged.
  // spanNameFormat: "semconv",
  // Optional: extra known methods on top of the built-in set (additive only)
  // knownHttpMethods: ["PROPFIND"],
  // Recommended: keep span-name cardinality bounded for unmatched routes (404s)
  // from scanner/probe traffic. "path" remains the default for compatibility.
  unmatchedRouteSpanName: "method",
});

// In route handlers, retrieve the current span for manual instrumentation
fastify.get("/api/files/:id", async (req, res) => {
  const span = OTelRequestSpan(req);
  // span is `Span | undefined` — guard or pass along
  if (span) {
    span.setAttribute("custom.attr", "value");
  }
  // ...
});

// Or run handler work inside the request context so everything created
// within it automatically becomes a child of the HTTP span:
fastify.get("/api/files", async (req, res) => {
  const ctx = OTelRequestContext(req);
  if (!ctx) {
    return res.send({ files: [] });
  }
  return context.with(ctx, async () => {
    const childSpan = tracer.startSpan("load-files");
    // ... do work ...
    childSpan.end();
  });
});
```

> **Production tip:** set `unmatchedRouteSpanName: "method"` (or opt in to `spanNameFormat: "semconv"`, which always names unmatched requests after the method) to keep span-name cardinality bounded when scanners and probes hit unmatched routes (404s) with arbitrary paths; `"path"` remains the default for backward compatibility. The full request path is always kept in `url.path`.

## Exported API

### `StandardTracerFastifyRegisterHooks(fastify, standardTracer, standardLogger, options?)`

Registers five Fastify hooks:

| Hook             | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onRequest`      | Extracts W3C trace context from incoming headers. Creates a `SpanKind.SERVER` span named after the route (except for [slow-list requests](#slow-list-requests-lazy-tracing), which defer span creation and store the extracted context/wall-clock start time instead): `METHOD-<route template>` in the default `"legacy"` format (path or method fallback when no route matched, see `unmatchedRouteSpanName`; unknown methods use `_OTHER`) or `{method} {route}` with `spanNameFormat: "semconv"` (see [Span naming](#span-naming-and-attributes)). Stores the span, its context, the start time and the owning histogram in one internal per-request state record (a `WeakMap` keyed on the request). Skips OPTIONS requests, paths outside all configured `rootApiPath` prefixes, routes matched by `excludeRoutes`, and ignored span names. |
| `onResponse`     | Materializes a deferred slow-list span first when the response is 5xx or the duration reaches `slowThresholdMs` (see [Slow-list requests](#slow-list-requests-lazy-tracing)). Ends the span: records `http.response.status_code` and sets the span status per the current OTel HTTP semantic conventions for server spans — **unset for 1xx–4xx, ERROR for 5xx** — then ends the span and clears the per-request state. A span on which `onError` already recorded an error keeps its ERROR status. Returned 5xx responses without a recorded exception also get `error.type` set to the status code as a string (e.g. `"500"`).                                                                                                                                                                                                                  |
| `onError`        | Materializes a deferred slow-list span first (thrown errors are always traced). Sets span status to ERROR, records `error.type` and the exception, and logs the error via `ModuleLogger` with trace context: **`warn` (no stack) for client errors** (`400 <= statusCode < 500`, e.g. validation 400 or 403), `error` otherwise. A thrown error whose `statusCode` is 2xx/3xx, negative or non-numeric is not a client error and is logged at error level with its stack. Non-`Error` throws are normalized to an `Error` first.                                                                                                                                                                                                                                                                                                                  |
| `onRequestAbort` | Ends the span with ERROR status and `error.type = "client_abort"` when the client aborts the request.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `onTimeout`      | Ends the span with ERROR status and `error.type = "timeout"` when the connection times out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

Registration is idempotent across the instance tree: a second registration on the same instance **or on an encapsulated child of an already-registered instance** is ignored with a warning. The internal `otelUtilsFastifyHooksRegistered` decorator marks a registered instance and is inherited by encapsulated children; a child registered before its root cannot be detected at registration time and is additionally neutralized per request, so a request is never instrumented twice. Hooks are registered globally and cannot be removed — register them **once**, at the root of the Fastify instance.

**Telemetry ownership across registrations:** a traced request produces one span and **at most one** `http.server.request.duration` observation, regardless of hook ordering. The span is created by the first registration in hook execution order that traces the request. The observation is recorded by the first registration in hook execution order that both **handles the request** (traces it now, or defers a slow-list request) and provides a `standardMeter`; a registration that filters the request out never records for it. A deferred slow-list request produces its span only if the request turns out to be interesting, but always produces its single observation when a meter is provided. Consequently, a request traced only by registrations without a `standardMeter` records no metric, while a metered root still records it when an unmetered child registers first.

Tracing is **fail-open**: a fault in any hook (including a throwing tracer, span or logger) is caught, logged once at warn level through the `ModuleLogger`, and the request continues untraced — instrumentation never fails the request. If `onRequest` fails after the span was created, the span is ended (best effort) before the request continues untraced, so it is not leaked.

**Options:**

| Field                    | Type                                         | Default    | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------ | -------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rootApiPath`            | `string \| string[]?`                        | `"/api"`   | One or more root path prefixes: only the paths themselves and paths under `"<prefix>/"` are traced (segment boundary check: `/apiary` is **not** traced, `/apiary/...` neither). `"/"` in any entry traces everything. Each entry is normalized at registration with a warning: trimmed, a missing leading `/` is prepended and trailing slashes are removed; `""` (or whitespace-only) means `"/"`. Duplicate normalized entries are deduplicated; non-string entries warn and are ignored; an empty array or an array with no valid entry warns and falls back to `["/api"]`; a non-string, non-array value warns and falls back to `"/api"`. Every prefix boundary is compared against the raw path first, then against its percent-decoded form (the router matches encoded targets by their decoded path, so `/%61pi/...` and `/api%2F...` under `/api` are traced); malformed percent-encoding falls back to the raw path (fail-open). The `url.path` attribute keeps the raw request path. |
| `serverAddress`          | `StandardTracerFastifyServerAddressOptions?` | —          | `{ address?: string; port?: number }` — fixed `server.address` / `server.port` values for HTTP spans instead of deriving them from the client-controlled `Host` header (or `X-Forwarded-Host` under `trustProxy`). Each provided field overrides only that attribute; a missing field keeps the request-derived value and `url.scheme` stays request-derived. `address` is trimmed, must be non-empty and has one pair of surrounding IPv6 brackets stripped (`[::1]` → `::1`); `port` must be a finite integer between `0` and `65535`. Invalid fields or a non-object option warn at registration and are ignored (fallback to the request-derived value); the option never throws. Empty by default.                                                                                                                                                                                                                                                                                           |
| `excludeRoutes`          | `StandardTracerFastifyExcludeRoute[]?`       | —          | Route-template exclusions applied at registration, independent of the span-name ignore and slow lists: `Array<{ route: string; method?: string }>`. `route` is trimmed and must be non-empty and start with `/`; it is compared exactly against the matched route template (`req.routeOptions.url`, e.g. `"/api/files/:id"`). `method` is optional: omitted or `"*"` excludes every method on the route, otherwise it is trimmed, uppercased, must be a valid HTTP method token and is compared case-insensitively with the request method. Excluded requests produce no span, no request context, no deferred state and no metric observation, and a registration excluding the route never adopts another registration's metric; unmatched routes are never excluded. Invalid entries or a non-array option warn and are ignored. Empty by default.                                                                                                                                             |
| `spanNameFormat`         | `"legacy" \| "semconv"?`                     | `"legacy"` | Span-name format. `"legacy"`: `METHOD-<route>` (`GET-/api/files/_id`), sanitized, with the path or method fallback for unmatched routes. `"semconv"`: `{method} {route}` with the route template exported verbatim (`GET /api/files/:id`, created with `StandardTracer.startSpan`'s `sanitizeSpanName: false` option; only ASCII control characters are stripped), `HTTP` as the method for unknown methods, and the method only for unmatched routes (never the URI path). Ignore lists match the exported name, so their content differs between formats.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `knownHttpMethods`       | `string[]?`                                  | —          | Additional known HTTP methods on top of the built-in set (RFC 9110 methods plus `PATCH` and `QUERY`). Entries are trimmed, uppercased and deduplicated; invalid entries warn and are ignored. Additive only — built-in methods can never become `_OTHER`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ignoreList`             | `string[]?`                                  | —          | Exact span names to skip, matching the exported format (e.g. `"GET-/api/files/_id"` in legacy, `"GET /api/files/:id"` in semconv). Entries are trimmed and normalized for the selected format at registration (so `"GET-/api/files/:id"` matches without manual sanitization); invalid entries warn and are ignored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ignoreListPrefix`       | `string[]?`                                  | —          | Skip when the span name **starts with** any of these (native `startsWith`). Entries are trimmed and normalized for the selected format at registration; invalid entries warn and are ignored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ignoreListSuffix`       | `string[]?`                                  | —          | Skip when the span name **ends with** any of these (native `endsWith`). Entries are trimmed and normalized for the selected format at registration; invalid entries warn and are ignored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `slowList`               | `string[]?`                                  | —          | Exact span names traced **only when interesting** (slow-list). Matching requests create no span and no request context in `onRequest`; a backdated `SpanKind.SERVER` span (parented to the extracted caller context) is materialized only when the request takes at least `slowThresholdMs`, returns a 5xx response, throws an error (`onError`), is aborted or times out. The `http.server.request.duration` histogram is still recorded for every slow-list request. Entries are trimmed and normalized like ignore lists for the selected `spanNameFormat`; invalid entries warn and are ignored. Ignore lists take precedence over slow lists (no span, no metric). See [Slow-list requests](#slow-list-requests-lazy-tracing).                                                                                                                                                                                                                                                               |
| `slowListPrefix`         | `string[]?`                                  | —          | Slow-list entries matched when the span name **starts with** any of these (native `startsWith`). Same normalization and precedence rules as `slowList`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `slowListSuffix`         | `string[]?`                                  | —          | Slow-list entries matched when the span name **ends with** any of these (native `endsWith`). Same normalization and precedence rules as `slowList`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `slowThresholdMs`        | `number?`                                    | `100`      | Minimum request duration (milliseconds) for a slow-list request to materialize its backdated span. `0` materializes every slow-list request. Invalid values (negative, non-finite or non-number) warn and fall back to `100`. Has no effect on requests that are not on the slow list.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `unmatchedRouteSpanName` | `"path" \| "method"?`                        | `"path"`   | Span-name policy for requests that did not match a route (e.g. 404s) in the `"legacy"` format; ignored with `spanNameFormat: "semconv"`, where unmatched requests are always named after the method only. `"path"`: sanitized request path — today's behavior; note the unbounded cardinality from scanner/probe traffic and that attacker payloads end up as span names. `"method"`: method only (e.g. `GET`), keeping cardinality bounded; ignore lists then match `"GET"` for unmatched requests. Invalid values warn and fall back to `"path"`. Unknown methods use `_OTHER` with either policy. The full path is always kept in `url.path`; matched routes are unaffected.                                                                                                                                                                                                                                                                                                                   |
| `standardMeter`          | `StandardMeter?`                             | —          | When provided, records the `http.server.request.duration` histogram (seconds) for traced requests, created with the semconv unit, description and bucket boundaries. See [Metrics](#metrics-http-server-requestduration) below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `histogramOptions`       | `StandardTracerFastifyHistogramOptions?`     | —          | `{ unit?: string; description?: string; explicitBucketBoundaries?: number[] }` — metadata and aggregation of the duration histogram. Defaults are the semconv values (unit `s`, description `Duration of HTTP server requests.`, semconv boundaries). Only used when `standardMeter` is provided. Values are always recorded in seconds, so overriding `unit` only relabels the metric.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `unprefixedMetricName`   | `boolean?`                                   | `false`    | Export the histogram under the exact semconv name `http.server.request.duration` instead of the default `<SERVICE_ID>.http.server.request.duration`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

All three ignore lists are checked **in order** (exact → prefix → suffix) with **short-circuit evaluation** — as soon as one matches, the remaining checks are skipped for maximum performance. Slow lists are only evaluated after every ignore list: a request that matches both an ignore list and a slow list is not traced at all (no span, no metric). Exact slow-list names are matched through a `Set`, followed by prefix and suffix checks. `excludeRoutes` is evaluated earlier, at the route-template level before span-name building and ignore/slow matching, and is independent of the span-name lists.

### Slow-list requests (lazy tracing)

High-volume endpoints such as polling routes or health checks usually produce trivial spans that are worth keeping only when something goes wrong or the request is slow. Listing them in `slowList` / `slowListPrefix` / `slowListSuffix` defers their span:

- `onRequest` creates **no span and no request context**. `OTelRequestSpan(req)`, `OTelRequestContext(req)` and the `req.tracerSpanApi` alias stay `undefined` in route handlers for a slow-list request.
- The wall-clock request start time, monotonic start time and extracted caller context (`traceparent`) are captured in the per-request state.
- The `http.server.request.duration` histogram is still recorded for **every** slow-list request, whether or not a span is materialized, with the same attributes and `error.type` rules as other requests.
- A backdated `SpanKind.SERVER` span (start time = request start) is materialized — parented to the extracted caller context — only when at least one of these holds:
  - the request took at least `slowThresholdMs` milliseconds (`0` materializes every slow-list request; the default is `100`);
  - the response status is 5xx;
  - the handler throws an error (`onError` materializes the span before recording the exception, `error.type` and the error log, so error correlation is preserved);
  - the client aborts (`onRequestAbort`) or the connection times out (`onTimeout`).
- A fast 2xx/4xx response that returns without throwing stays untraced: no span, no trace log, one histogram observation. Returned 5xx responses and thrown errors always produce a span even when the request is fast.
- Ignore lists take precedence: a request matching an ignore list is not traced and no metric is recorded, even when it also matches a slow list.
- Because handler context is `undefined`, spans created inside a slow-list handler with `OTelRequestSpan(req)` are not parented to the (future) request span; when a slow-list span is created it is parented to the incoming `traceparent` like any other HTTP span.

### Span naming and attributes

Span names depend on `spanNameFormat` (default `"legacy"`):

| Request                             | `"legacy"` (default)                                               | `"semconv"`              |
| ----------------------------------- | ------------------------------------------------------------------ | ------------------------ |
| Matched `/api/files/:id`, `GET`     | `GET-/api/files/_id`                                               | `GET /api/files/:id`     |
| Matched `/api/files/:id`, unknown   | `_OTHER-/api/files/_id`                                            | `HTTP /api/files/:id`    |
| Matched route, extended method      | `PROPFIND-/api/...`                                                | `PROPFIND /api/...`      |
| Unmatched, `GET`                    | `GET-/api/unknown` (`GET` with `unmatchedRouteSpanName: "method"`) | `GET` (never the path)   |
| Unmatched, unknown method           | `_OTHER-/api/unknown` (`_OTHER` with the method policy)            | `HTTP`                   |
| Unmatched route with a query string | never includes the query                                           | never includes the query |

- `"legacy"`: `METHOD-<route>` with the route template for matched routes, and the sanitized request path or the method as fallback for unmatched routes (see `unmatchedRouteSpanName`). Unknown methods are normalized to `_OTHER` in both the span name and `http.request.method`. Names are sanitized with the same regex used by `@devopsplaybook.io/otel-utils` (`[^a-zA-Z0-9-_/]` → `_`).
- `"semconv"`: `{method} {route}` using the verbatim route template (`:id`, spaces and regex parameters are preserved end-to-end: the span is created with `StandardTracer.startSpan(..., { sanitizeSpanName: false })`, so the exported span name is exactly `GET /api/files/:id`; only ASCII control characters are stripped). This requires `@devopsplaybook.io/otel-utils` `^1.28.0`. Unknown methods use `HTTP` as the `{method}` in the span name while `http.request.method` stays `_OTHER` and `http.request.method_original` records the verbatim method. Unmatched requests (404s, scanner/probe traffic) are named after the method only (`GET`, or `HTTP` for unknown methods) — **never** the URI path — keeping cardinality bounded. `unmatchedRouteSpanName` is ignored in this format.
- Ignore lists (`ignoreList`, `ignoreListPrefix`, `ignoreListSuffix`) and slow lists (`slowList`, `slowListPrefix`, `slowListSuffix`) match the exported span name, so their content differs between formats (`GET-/api/files/_id` versus `GET /api/files/:id`). Entries are trimmed and normalized automatically at registration for the selected format.
- The query string is never part of the span name.
- Spans are created with `SpanKind.SERVER` and the usual synthetic `StandardTracer` attributes (`http.request_method=BACKEND`, synthetic `http.route`) are **not** added — real HTTP attributes are set instead.

Attributes set on each HTTP span:

| Attribute                      | Value                                                                                                                                                                                                                                                                                                    |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `http.request.method`          | Request method (`GET`, `POST`, ...). Known methods are the RFC 9110 methods plus `PATCH` and `QUERY`, extended by `knownHttpMethods`; anything else is recorded as `_OTHER`                                                                                                                              |
| `http.request.method_original` | Verbatim request method — only when `http.request.method` is `_OTHER`                                                                                                                                                                                                                                    |
| `url.path`                     | Request path, **without** query string                                                                                                                                                                                                                                                                   |
| `url.scheme`                   | `http` or `https` from `req.protocol` (honours Fastify `trustProxy`)                                                                                                                                                                                                                                     |
| `server.address`               | `serverAddress.address` when configured; otherwise `req.hostname` with a single pair of surrounding IPv6 brackets removed (`[::1]` → `::1`) — omitted when empty (e.g. HTTP/1.0 request without `Host`)                                                                                                  |
| `server.port`                  | `serverAddress.port` when configured; otherwise `req.port` — omitted when absent                                                                                                                                                                                                                         |
| `network.protocol.version`     | `req.raw.httpVersion` (e.g. `1.1`, `1.0`)                                                                                                                                                                                                                                                                |
| `http.route`                   | Route template — only when the request matched a route                                                                                                                                                                                                                                                   |
| `http.response.status_code`    | Response status code                                                                                                                                                                                                                                                                                     |
| `error.type`                   | `error.name` when it is not the generic `Error`, otherwise `error.code` (e.g. `FST_ERR_VALIDATION` for Fastify errors), otherwise `Error`; `client_abort` / `timeout` for aborted/timed out requests; the status code as a string (e.g. `"500"`) for returned 5xx responses without a recorded exception |

The query string is not recorded (`url.query` is not set).

`server.address` and `server.port` are derived from the client-controlled `Host` header — or from `X-Forwarded-Host` when Fastify `trustProxy` is enabled and the connecting peer is trusted — so they are only as trustworthy as the deployment's proxy configuration. `server.address` is the IP literal or hostname with a single pair of surrounding IPv6 brackets stripped (`[::1]` → `::1`), as the semantic conventions require. Arbitrary `Host` values also become attribute values: if inbound host names are not constrained by a proxy or load balancer, that introduces cardinality. To avoid trusting the client-provided host or to keep the attributes low-cardinality, configure the opt-in `serverAddress` option: `{ address?, port? }` fixes `server.address` and/or `server.port` independently (a missing field keeps the request-derived value; `url.scheme` remains request-derived). The option is validated at registration with a warning and fallback to the request-derived values for invalid fields, and defaults to deriving both attributes from the request and the Fastify proxy configuration.

### Span status: returned vs thrown 4xx

Span status follows the OTel HTTP semantic conventions for **returned** responses: **unset for 1xx–4xx** and **ERROR for 5xx**. **Thrown** errors are intentionally different: `onError` always sets ERROR and records `error.type` and the exception, even when Fastify turns the thrown error into a 4xx response (for example a validation error producing a 400). An exception is treated as an error regardless of the status code it produces, whereas a deliberately returned 4xx response is not a server error. This asymmetry is intentional; do not report it as a bug.

### Metrics: `http.server.request.duration`

When a [`StandardMeter`](https://github.com/devopsplaybook-io/otel-utils) is passed in `standardMeter`, the hooks record one histogram observation per handled request at span end — traced requests and deferred [slow-list requests](#slow-list-requests-lazy-tracing) alike (a fast slow-list request records the observation without creating a span):

- Name: `http.server.request.duration`, imported from the OTel semantic conventions as `METRIC_HTTP_SERVER_REQUEST_DURATION`. The histogram is created with the semconv metadata:
  - unit `s` (values are recorded in **seconds**);
  - description `Duration of HTTP server requests.`;
  - the semconv recommended explicit bucket boundaries, in seconds: `[0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10]`. These fine-grained sub-second buckets make p50/p95/p99 latency derivable from the metric (the SDK's millisecond-oriented default boundaries put every request under 5 seconds into a single bucket).
  - One deliberate deviation remains: `StandardMeter` prefixes the service id by default, so the metric is exported as `<SERVICE_ID>.http.server.request.duration`. This is kept unchanged for compatibility. Set `unprefixedMetricName: true` to export the exact semconv name `http.server.request.duration` instead.
  - `histogramOptions` overrides `unit`, `description` and/or `explicitBucketBoundaries`. `explicitBucketBoundaries` must be a non-empty array of finite numbers in strictly ascending order; valid custom boundaries are forwarded verbatim, while an invalid value logs a warning at registration and falls back to the semconv default boundaries. A non-object `histogramOptions` also warns and falls back to the defaults. Values are always recorded in seconds, so overriding `unit` only relabels the metric.
  - The instrument name is exact, but backend conventions may still apply at scrape/export time (e.g. Prometheus appends `_seconds` to a histogram whose unit is `s`).
- Attributes: `http.request.method` (normalized to `_OTHER` for methods outside the known set), the required `url.scheme`, the recommended `network.protocol.version`, `http.route` (only when a route matched) and `http.response.status_code` — or `error.type` (`client_abort` / `timeout`) instead of a status code for aborted/timed-out requests.
- Errors recorded by `onError` add the **same `error.type` as the span** to the metric **regardless of the response status code** — including 4xx produced by Fastify and 2xx/3xx produced by a custom error handler (the `http.response.status_code` is still recorded). The value is the specific error type when available (`error.name` or `error.code`, e.g. `FST_ERR_VALIDATION`), else `Error`.
- A returned 5xx response **without** a thrown error carries the status code as a string (e.g. `"500"`); a returned 1xx–4xx without a thrown error carries no `error.type`; abort/timeout without a prior thrown error keep `client_abort`/`timeout` instead of a status code. A specific thrown-error value is never replaced by the status code or by a later abort/timeout.
- Deliberately **not** recorded on the metric: `http.request.method_original` (bounded cardinality) and `server.address` / `server.port` (semconv opt-in), so the metric attributes stay low-cardinality.
- The same `rootApiPath` / `excludeRoutes` / ignore-list filtering applies: excluded or ignored requests never record, and the histogram counts every request the registration handles, including slow-list requests that produced no span. A slow-list request that materializes a span on 5xx, thrown error, abort or timeout records the same `error.type` as the span.

**Ownership across registrations.** When several registrations see the same request (for example hooks registered on an encapsulated child and on its root), the request still produces exactly one observation. It is recorded with the histogram of the first registration in hook execution order that **handles the request (traces it or defers it as a slow-list request) and has a `standardMeter`**. A registration that filters the request out (`rootApiPath`, `excludeRoutes`, ignore lists, OPTIONS) never records for it, even when it has a meter. A registration without `standardMeter` produces no metric even when another registration has one; a request traced only by unmetered registrations records nothing. Hook ordering therefore never changes which span or observation a request gets.

```typescript
const meter = new StandardMeter(config);
StandardTracerFastifyRegisterHooks(fastify, tracer, logger, {
  standardMeter: meter,
  // Optional: export the exact semconv name instead of
  // `<SERVICE_ID>.http.server.request.duration`
  unprefixedMetricName: true,
  // Optional: override the histogram metadata and bucket boundaries.
  // Values are always recorded in seconds.
  // histogramOptions: {
  //   explicitBucketBoundaries: [0.001, 0.01, 0.1, 1, 10],
  // },
});
```

When the option is omitted (default), no metrics are recorded.

### `OTelRequestSpan(req)`

Retrieves the active span for a Fastify request from the internal `WeakMap`.

|               |                                                                                                                                                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Parameter** | `req: FastifyRequest`                                                                                                                                                                                                                             |
| **Returns**   | `Span \| undefined` — `undefined` when the request was skipped, when it is a deferred slow-list request (no span has been materialized yet; a span created after the fact is backdated and never visible to the handler), or after the span ended |

Use it to parent spans created in route handlers:

```typescript
const childSpan = tracer.startSpan("my-work", OTelRequestSpan(req));
```

### `OTelRequestContext(req)`

Retrieves the OpenTelemetry `Context` for a Fastify request: the incoming W3C trace context with the HTTP span set as active span.

|               |                                                                                                                                                                         |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Parameter** | `req: FastifyRequest`                                                                                                                                                   |
| **Returns**   | `Context \| undefined` — `undefined` when the request was skipped, when it is a deferred slow-list request (no span has been materialized yet), or after the span ended |

Because Fastify runs hooks and handlers in separate async contexts, the span cannot be active automatically after the `onRequest` hook returns. Wrapping handler work in `context.with(OTelRequestContext(req), ...)` makes any span created inside it a child of the HTTP span:

```typescript
fastify.get("/api/files/:id", async (req, res) => {
  const ctx = OTelRequestContext(req);
  if (!ctx) {
    return res.send({});
  }
  return context.with(ctx, async () => {
    const childSpan = tracer.startSpan("load-file"); // child of the HTTP span
    // ...
    childSpan.end();
  });
});
```

### Deprecated: `req.tracerSpanApi`

The span is also assigned to `req.tracerSpanApi` as a deprecated compatibility alias. **Deprecated in favor of `OTelRequestSpan(req)`**: it keeps working for the whole 1.x line and is **removed in 2.0.0**. New code must use `OTelRequestSpan(req)`.

The two known consumers migrated to `OTelRequestSpan(req)` on 2026-10-02 (`common-utils` PR #27 and `kubernetes-web-lightclient` PR #45). No maintained consumer is expected to read the alias: the `cloudcost` copy (`cloudcost-server/src/OTelContext.ts`) is a dead local shim that nothing imports, and `telepathy` uses the exported hooks and `StandardTracer` without the alias.

**2.0.0 removal criterion:** before the 2.0.0 release, a code search of the `devopsplaybook-io` organization must return no maintained code reading `req.tracerSpanApi` outside this repository (the dead `cloudcost` shim must be deleted or migrated), and the alias is then removed from this package. Until then it stays available but deprecated.

## Architecture

```
Incoming Request
  │
  ▼
onRequest hook
  ├── propagator.extract(headers)  ← W3C trace context from caller
  ├── context.with(ctx, () => { ... })
  │     └── standardTracer.startSpan(spanName, undefined, { kind: SERVER })
  │           └── WeakMap<req, { span, context, startTime, method, routeTemplate, path, errorType?, histogram? }>
  └── Route handler
        └── OTelRequestSpan(req)
              or context.with(OTelRequestContext(req), () => ...)
onResponse / onError / onRequestAbort / onTimeout
  └── WeakMap.get(req) → per-request state
        ├── span.setStatus({ code })
        ├── span.setAttribute(...)
        ├── histogram.record(duration)  ← only when the owning state has one
        ├── span.end() / span.recordException(error)
        └── WeakMap.delete(req)
```

The span, context, start time, captured normalized method, route template and path, and owning histogram are stored in one per-request state record in a `WeakMap` rather than as properties on the request object, avoiding type pollution and allowing natural garbage collection. Slow-list requests store that record in a deferred form (`span`/`context` absent, wall-clock start time and extracted caller context captured); the span, context and `tracerSpanApi` alias are filled in only when the request materializes (slow, 5xx, thrown error, abort or timeout) — then the backdated span is created and ended by the same `endSpan` path. `onResponse` reuses the captured method and route template so the span and the metric always derive `http.route` identically. The `tracerSpanApi` alias is set to `undefined` when the span ends (it is a plain property, so it must be cleaned up explicitly).

## Behavior changes in 1.20.0

- **New opt-in `serverAddress` option**: fixes `server.address` and/or `server.port` on HTTP spans instead of deriving them from the client-controlled `Host` header (or `X-Forwarded-Host` under `trustProxy`). Both fields are optional (a missing field keeps the request-derived value; `url.scheme` stays request-derived), `address` is trimmed with IPv6 brackets stripped and `port` must be an integer in `0..65535`. Invalid fields warn at registration and fall back to the request-derived values. The default leaves attributes unchanged.
- **`rootApiPath` now accepts an array of prefixes** (`string | string[]`): the same normalization, segment-boundary and raw-then-decoded matching rules apply to every prefix. Duplicate normalized entries are deduplicated; non-string entries warn and are ignored; an empty array or an array with no valid entry warns and falls back to `["/api"]`. String values behave exactly as before.
- **New opt-in `excludeRoutes` option**: excludes exact route templates (optionally per HTTP method, or all methods with an omitted method or `"*"`) at registration, independent of the span-name ignore/slow lists. Excluded requests produce no span, no request context, no deferred state and no metric observation and never adopt another registration's metric; unmatched routes are never excluded. Invalid entries warn and are ignored. Empty by default.
- **Internal per-request hot-path trimming (no behavior change)**: `rootApiPath` boundaries are precomputed at registration, `getRequestPath` uses `indexOf("?")` + `slice` instead of allocating a `split("?")` array, matched-route span names are served from a bounded (1024-entry, FIFO) per-registration cache while unmatched-route handling stays uncached, and the five lifecycle hooks use Fastify's callback style instead of `async` handlers (measured cheaper, no per-hook promise) with the same fail-open try/catch handling.
- No new metric (the `http.server.request.duration` histogram is still the only instrument), no default or behavior change, no breaking export — hence a minor version bump.

## Dependency and CI hygiene in 1.19.0

- Refreshed the dev-only lockfile entries with `npm audit fix` (`cross-spawn` 7.0.6 -> 7.1.2, `js-yaml` 3.15.2 -> 3.16.0, `glob` 13.0.6 -> 13.0.7, `semver` 7.8.5 -> 7.8.6 and 6.3.1 -> 6.3.2), clearing the critical `cross-spawn` and high `js-yaml` advisories. `npm audit --omit=dev` remains clean; the remaining moderate Jest-chain advisories are tracked by the regular dependency-update tasks.
- Pinned the reusable `common-utils` GitHub Actions workflows to a commit SHA instead of the floating `@main` branch (see `.github/workflows/`), since `NPM_TOKEN` is passed to them.
- No runtime behaviour change, no new metric.

## Behavior changes in 1.16.0

- **New opt-in slow lists for high-volume endpoints**: `slowList` (exact), `slowListPrefix` and `slowListSuffix` mark span names to trace lazily, with `slowThresholdMs` (default `100` ms; `0` traces every slow-list request). Entries are trimmed and normalized like ignore lists for the selected `spanNameFormat`; invalid entries warn and are ignored, and invalid `slowThresholdMs` values warn and fall back to `100`. Defaults keep the existing behavior: without a slow list every request is traced eagerly as before.
- **A fast, successful slow-list request produces no span, no request context and no log line** — `OTelRequestSpan(req)`, `OTelRequestContext(req)` and `req.tracerSpanApi` stay `undefined` in its handler. A backdated `SpanKind.SERVER` span (start time = request start, parented to the incoming `traceparent`) is materialized only when the request takes at least `slowThresholdMs`, returns a 5xx response, throws an error, is aborted or times out. Materialized spans carry the same attributes, status, `error.type`, exception events and error logs as eager spans.
- **The `http.server.request.duration` histogram is still recorded for every slow-list request**, including fast ones that produce no span. Ignore lists take precedence over slow lists: a request matching both is not traced and records no observation.
- No new metric, no breaking export, option or default change — hence a minor version bump.

## Bug fixes in 1.14.0

- **The `rootApiPath` boundary now classifies percent-encoded targets like the router.** The boundary check compared the raw request path only, so a target whose encoded prefix segment routes to a configured route (e.g. `/%61pi/test` → `/api/test`) was filtered out and produced no span. The check now falls back to the percent-decoded path when the raw path does not match, so encoded targets under the prefix are traced (including encoded-slash targets such as `/api%2Ftest`, which Fastify answers with a 404 and which now get an unmatched-route span). Raw matches are still short-circuited before any decoding, so the common case does no extra work.
- **Fail-open on malformed percent-encoding.** A path whose decoding throws is compared in its raw form; the boundary check never throws. The recorded `url.path` attribute and every other span attribute/naming policy are unchanged (the raw request path is still recorded).
- The per-request hot-path optimizations from 1.12.0 (prebuilt exact `ignoreList` `Set`, captured method/route template reused in `endSpan`, state-based metric adoption) were re-verified as present; no code change was needed for them.
- No new metric, no new option and no breaking export — the `rootApiPath` classification change is the only behaviour change, hence a minor version bump.

## Documentation and metadata changes in 1.13.0

- Corrected the README peer-dependency table: `@devopsplaybook.io/otel-utils` is `^1.14.5`, matching `package.json` (the table still showed `^1.9.1`).
- Corrected the `package.json` `license` field from `"ISC"` to `"MIT"` so the npm metadata matches the MIT `LICENSE` file. The `LICENSE` text is unchanged and is still shipped in the published package.
- No runtime behaviour change.

## Bug fixes in 1.12.0

- **The duration metric now carries `error.type` for every thrown error.** Previously `http.server.request.duration` only gained `error.type` for 5xx responses, so a thrown error that Fastify answered with a 4xx (or a custom error handler answered with a 2xx/3xx) was visible as `ERROR` + `error.type` in traces but not in the metric. The metric now mirrors the span's `error.type` for any error recorded by `onError`, regardless of the status code, and still records `http.response.status_code`. Returned 5xx responses without a thrown error keep the status-code default (`"500"`). This adds attribute values to the existing histogram; **no new metric** and no new instrument.
- **Client-error log level restricted to 400–499.** `onError` previously logged any thrown error with `statusCode < 500` at warn without a stack, so a thrown error carrying a 2xx/3xx (or negative/non-numeric) `statusCode` could hide a real failure. Only `400 <= statusCode < 500` is treated as a client error now; every other thrown error is logged at error level with its stack.
- **Internal hot-path hygiene.** The exact `ignoreList` is matched through a `Set` built at registration instead of an array scan, the metric-adoption path derives its decision from the captured per-request state instead of re-splitting the URL, and `onResponse` reuses the method and route template captured in `onRequest` so the span and metric always derive `http.route` identically.
- No public API, option or default change; the metric change is attribute-only and additive — hence a minor version bump.

## Documentation and dependency changes in 1.11.0

- Aligned the peer-dependency table with `package.json` (it was still documented as `^1.3.0`); the current range is maintained in [Installation](#installation).
- Corrected the dependency table: the `Span` type comes from the declared `@opentelemetry/sdk-trace` dependency; `@opentelemetry/sdk-trace-base` is only transitive.
- Removed version-anchored wording from the server-address, 1.3.0 peer and 1.7.0 metric notes, so they describe the current code and the deviations that remain: the `<SERVICE_ID>.` metric prefix (opt out with `unprefixedMetricName`), the legacy default span-name format (`spanNameFormat: "semconv"` opt-in) and the `"path"` fallback for unmatched routes (`unmatchedRouteSpanName: "method"` recommended).
- Lockfile-only dependency refresh (no declared range changed): `fast-uri` 4.2.1 → 4.2.3 and its nested 3.1.8 copies → 3.1.9, `babel-plugin-istanbul` 8.0.0 → 8.0.2. `npm audit --omit=dev` reports 0 vulnerabilities; the remaining advisories are confined to the Jest 30 development chain, which has no non-breaking fix.
- No runtime behaviour change.

## Behavior changes in 1.10.0

- **`QUERY` is a known HTTP method**: requests using `QUERY` are recorded as `http.request.method=QUERY` (and `QUERY`-prefixed legacy span names) instead of `_OTHER`. This is an intentional correction to the current HTTP semantic conventions; no other method changes.
- **IPv6 `server.address` is an IP literal**: a single pair of surrounding brackets is stripped from `req.hostname` (`[::1]` → `::1`); `server.port` is unchanged and non-IPv6 hosts are unaffected.
- **New opt-in `spanNameFormat: "semconv"`**: emits `GET /api/files/:id`, `HTTP <route>` for unknown methods and method-only names for unmatched routes (never the URI path). The default `"legacy"` format is unchanged.
- **New additive `knownHttpMethods`**: extends the built-in known method set (RFC 9110 methods plus `PATCH` and `QUERY`). Entries are trimmed, uppercased and deduplicated; invalid entries warn and are ignored. Built-in methods can never be replaced.
- **Options are validated and normalized at registration** (a warning and a safe fallback instead of silently misbehaving): `rootApiPath: "api"` now traces `/api/...` (previously it traced nothing), `""` now means `/` (trace everything), invalid `unmatchedRouteSpanName`/`spanNameFormat` values fall back, and invalid ignore-list entries are ignored. Ignore-list entries are trimmed and sanitized automatically, so `GET-/api/files/:id` matches the exported `GET-/api/files/_id`.
- No new metric and no breaking export or option-name change — hence a minor version bump.

Consumers opt in to `spanNameFormat: "semconv"` and update ignore lists to the exported names (`GET /api/files/:id`). `QUERY` and the IPv6 fix take effect automatically. `rootApiPath` values without a leading slash now work (with a warning); an empty string now means `/`.

## Behavior changes in 1.9.0

- **The `http.server.request.duration` histogram is semconv-compliant**: it is now created with the semconv unit `s`, the description `Duration of HTTP server requests.` and the semconv recommended explicit bucket boundaries `[0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10]` seconds. Previously the SDK's millisecond-oriented defaults put every request under 5 seconds into one bucket, making p50/p95/p99 impossible to derive.
- **New `histogramOptions`**: override the histogram `unit`, `description` and/or `explicitBucketBoundaries`. Values are always recorded in seconds, so overriding `unit` only relabels the metric.
- **New `unprefixedMetricName`**: set to `true` to export the exact semconv name `http.server.request.duration`. The default name `<SERVICE_ID>.http.server.request.duration` is unchanged for compatibility.
- No new metric and no span behaviour change. Additive and non-breaking — hence a minor version bump.

## Bug fixes in 1.8.0

- **Cross-registration telemetry ownership fixed**: the per-request span, context, start time and metric histogram are now stored in a single per-request state record owned by the registration that created the span. Previously they lived in four module-level `WeakMap`s shared by every registration while each registration recorded with its own histogram, so a request handled by a child scope registered before its root could silently record no observation, or the `onResponse` hook could throw `Cannot mix BigInt and other types, use explicit conversions` when the span creator had no meter and the ending registration did. A traced request now produces one span and at most one observation, recorded with the meter of the first registration in hook execution order that traces the request and has a `standardMeter`.
- No new option, no new metric, and no change to metric names, units or bucket boundaries. Single-registration behaviour is unchanged.

## Documentation changes in 1.7.0

- Refreshed the `req.tracerSpanApi` deprecation note: both known consumers migrated on 2026-10-02, no maintained consumer remains, concrete 2.0.0 removal criterion.
- Fixed the `StandardMeter` link (wrong GitHub organization).
- Documented the intentional span-status asymmetry for thrown 4xx responses and the metric deviations as they stood then (`<SERVICE_ID>.` prefix and the SDK default unit/boundaries; the unit, description and buckets have been semconv-aligned since 1.9.0).
- Recommended `unmatchedRouteSpanName: "method"` in the quick start; `"path"` remains the default.
- Added `repository`, `homepage`, `bugs` and `author` metadata to `package.json`.
- No runtime behaviour change.

## Behavior changes in 1.6.0

- **Duplicate registration across encapsulation no longer double-instruments**: registering the hooks at the root and again inside `fastify.register()` is detected (inherited `otelUtilsFastifyHooksRegistered` decorator) and ignored with a warning; a child registered before the root is neutralized per request. One span is created and ended per request instead of a leaked first span.
- **`onRequest` setup failures no longer leak spans**: a span created before a failure in the hook (e.g. a throwing `setAttribute`) is ended best effort before the request continues untraced.
- No new metric, no dependency change, additive and non-breaking — hence a minor version bump.

## Behavior changes in 1.5.0

- **HTTP server spans follow the current semconv attributes**: `url.scheme`, `server.address`, `server.port` and `network.protocol.version` are now set on every traced span (`server.address`/`server.port` are omitted when the request carries no usable `Host` information).
- **Returned 5xx responses record `error.type`**: when no exception was recorded, the status code as a string (`"500"`) is added to both the span and the `http.server.request.duration` histogram. Thrown errors keep their specific `error.type` (error name or code such as `FST_ERR_VALIDATION`).
- **Unknown HTTP methods are normalized**: methods outside the IANA set are recorded as `http.request.method=_OTHER`, with the verbatim method in `http.request.method_original` on the span. Span names use `_OTHER-<route|path>` (or `_OTHER` with `unmatchedRouteSpanName: "method"`) and the histogram records `_OTHER` only.
- **The duration histogram gains `url.scheme` and `network.protocol.version`**. No new metric is recorded by default.
- These are additive, non-breaking changes — hence a minor version bump.

## Behavior changes in 1.4.0

- **Span status policy aligns with the current OTel HTTP semantic conventions** (consumer-visible): span status is left **unset for 1xx–4xx** responses (previously OK for ≤ 299 and ERROR for 4xx+) and stays ERROR for 5xx, exceptions, `client_abort` and `timeout`. Status-based dashboards will see fewer ERROR spans (routine 404/4xx traffic no longer counts as server errors) and no more OK statuses.
- **Client errors are logged at warn level**: `onError` logs errors with `statusCode < 500` via `logger.warn` (no stack), all others via `logger.error` as before — routine validation/auth failures no longer inflate error logs/alerts.
- **`error.type` is more specific**: `error.name` when not the generic `Error`, otherwise `error.code` (e.g. `FST_ERR_VALIDATION`), otherwise `Error`.
- **Tracing is fail-open**: a fault in a hook (throwing tracer/span/logger) is caught, logged once at warn level, and the request continues untraced instead of failing with a 500.
- **Absolute-form request targets** (`GET http://host/api/x HTTP/1.1`) are now traced with the parsed pathname (`url.path=/api/x`); previously they were silently not traced.
- New opt-in options (defaults preserve previous behavior): `unmatchedRouteSpanName` and `standardMeter`.
- A span on which `onError` recorded an error is never downgraded by a 2xx response produced by a custom error handler (regression fix).

## Behavior changes in 1.3.0

- Span names now use the **route template** for matched routes and the path fallback otherwise (previously the raw path, including dynamic segments), and are sanitized like `StandardTracer` span names. Update `ignoreList` entries accordingly (e.g. `"GET-/api/files/_id"`).
- `url.path` is now recorded **without** the query string.
- Spans are `SpanKind.SERVER`; synthetic `BACKEND` attributes from `StandardTracer` are no longer added.
- Client aborts and connection timeouts end the span with ERROR status and `error.type`.
- `rootApiPath` uses a segment boundary check (`/apiary` is no longer traced).
- Introduced the `@devopsplaybook.io/otel-utils` peer requirement for `StandardTracer.startSpan(name, parentSpan?, options?)` (the current peer range is in [Installation](#installation)).

## Dependencies

| Package                               | Type       | Purpose                                                    |
| ------------------------------------- | ---------- | ---------------------------------------------------------- |
| `@devopsplaybook.io/otel-utils`       | peer       | StandardTracer, StandardMeter and StandardLogger instances |
| `fastify`                             | peer       | Fastify web framework (v5)                                 |
| `@opentelemetry/api`                  | dependency | Context, span kind/status and histogram types              |
| `@opentelemetry/core`                 | dependency | W3C trace context propagator                               |
| `@opentelemetry/sdk-trace`            | dependency | `Span` type used by the hooks                              |
| `@opentelemetry/semantic-conventions` | dependency | HTTP semantic attribute and metric-name constants          |

`npm audit --omit=dev` reports no vulnerabilities in the shipped dependencies. The remaining moderate advisories are dev-only transitive dependencies of the Jest toolchain (the `glob`/`minimatch` chain and the `js-yaml`/`semver` tooling chain) and are tracked by the regular dependency-update tasks; they are not shipped in `dist/`.

## Build, lint, test

```bash
npm run build    # tsc → dist/, then type-checks the spec files (tsc --noEmit)
npm run lint     # oxlint index.ts src && prettier --check .
npm run format   # prettier --write .
npm test         # jest --coverage (coverage thresholds enforced)
```

`jest.setup.ts` clears ambient config/integration environment variables (`OPENTELEMETRY_*`, `OTEL_*`, `PLANNER_*`, `NOTIFICATIONS_*`, `KUBERNETES_WEB_TOKEN_*`, `GH_TOKEN*`, `GITHUB_TOKEN*`, `GIT_*`, `DATA_DIR`, `CONFIG_FILE`) before the suite and before each test so tests are hermetic regardless of the caller shell. The scrub is duplicated locally to avoid a dependency cycle with `common-utils`. OTel exporters are suppressed in `NODE_ENV=test` by `otel-utils` unless a test explicitly opts in with `OPENTELEMETRY_TEST_EXPORT=true`.
