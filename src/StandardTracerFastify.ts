import {
  sanitizeSpanName,
  StandardLogger,
  StandardMeter,
  StandardTracer,
} from "@devopsplaybook.io/otel-utils";
import {
  Context,
  context,
  defaultTextMapGetter,
  Histogram,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import type { Span } from "@opentelemetry/sdk-trace";
import {
  ATTR_ERROR_TYPE,
  ATTR_HTTP_REQUEST_METHOD,
  ATTR_HTTP_REQUEST_METHOD_ORIGINAL,
  ATTR_HTTP_RESPONSE_STATUS_CODE,
  ATTR_HTTP_ROUTE,
  ATTR_NETWORK_PROTOCOL_VERSION,
  ATTR_SERVER_ADDRESS,
  ATTR_SERVER_PORT,
  ATTR_URL_PATH,
  ATTR_URL_SCHEME,
  HTTP_REQUEST_METHOD_VALUE_OTHER,
  METRIC_HTTP_SERVER_REQUEST_DURATION,
} from "@opentelemetry/semantic-conventions";
import {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  HookHandlerDoneFunction,
} from "fastify";

const propagator = new W3CTraceContextPropagator();
// Semconv span names keep the server-provided route template verbatim; only
// ASCII control characters are stripped because they can break trace backends.
// oxlint-disable-next-line no-control-regex -- Control characters break backends and must be stripped.
const SPAN_NAME_CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;
const HTTP_METHOD_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const IPV6_BRACKET_RE = /^\[(.+)\]$/;
const SEMCONV_UNKNOWN_METHOD_SPAN_NAME = "HTTP";
const DEFAULT_ROOT_API_PATH = "/api";
const DEFAULT_SLOW_LIST_THRESHOLD_MS = 100;
const SPAN_NAME_CACHE_MAX_ENTRIES = 1024;
const EXCLUDE_ALL_METHODS = "*";
const INTERNAL_URL_BASE = "http://internal";

const HTTP_SERVER_REQUEST_DURATION_UNIT = "s";
const HTTP_SERVER_REQUEST_DURATION_DESCRIPTION =
  "Duration of HTTP server requests.";
// OTel semconv recommended explicit bucket boundaries for
// http.server.request.duration (seconds).
const DEFAULT_HTTP_SERVER_REQUEST_DURATION_BUCKET_BOUNDARIES: readonly number[] =
  [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];

// Known methods of the semconv `http.request.method` enum: the RFC 9110
// methods plus `PATCH` and `QUERY`. `knownHttpMethods` can extend this set.
// Everything else is recorded as `_OTHER` (with the verbatim method in
// `http.request.method_original`) to keep the attribute cardinality bounded.
const KNOWN_HTTP_METHODS = new Set([
  "CONNECT",
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
  "QUERY",
  "TRACE",
]);

type SpanNameFormat = "legacy" | "semconv";
type UnmatchedRouteSpanName = "path" | "method";

interface RequestState {
  // Undefined while a slow-list request is deferred (no span exists yet);
  // filled when the request is materialized (slow, 5xx, thrown error, abort
  // or timeout). Eager requests always have both from `onRequest`.
  span?: Span;
  context?: Context;
  startTime: bigint;
  // Wall-clock request start, used to backdate a materialized slow-list span.
  // Only captured for deferred requests.
  startTimeDate?: Date;
  // Incoming W3C trace context extracted from the request headers; a
  // materialized slow-list span is created inside it so it stays parented to
  // the caller span when the request carries a `traceparent`.
  callerContext: Context;
  // True while the request matched `slowList`/`slowListPrefix`/`slowListSuffix`
  // and no span has been materialized yet.
  deferred: boolean;
  spanName: string;
  errorType?: string;
  histogram?: Histogram;
  // Captured by the registration that created the span (or deferred state) so
  // that endSpan and the metric-adoption path never re-derive (and can never
  // disagree on) the normalized method, route template and path.
  method: string;
  routeTemplate?: string;
  path: string;
}

// One record per traced request. The span (and its context and start time) is
// created by the first registration in hook execution order that traces the
// request (slow-list requests start as a deferred state without a span); the
// histogram is filled by the first such registration that has a
// `standardMeter`, so an observation is never attributed to a registration
// that does not trace the request.
const requestStates = new WeakMap<FastifyRequest, RequestState>();
const registeredFastifyInstances = new WeakSet<FastifyInstance>();
// Decorators are inherited by encapsulated child instances, so the marker
// detects a registration made on any ancestor of the current instance.
const REGISTERED_DECORATOR_NAME = "otelUtilsFastifyHooksRegistered";

type FastifyRequestWithSpanAlias = FastifyRequest & { tracerSpanApi?: Span };

/**
 * Metadata and aggregation of the `http.server.request.duration` histogram.
 * Defaults reproduce the OTel HTTP semantic conventions.
 */
export interface StandardTracerFastifyHistogramOptions {
  /**
   * Histogram unit. Defaults to the semconv unit `"s"`. Durations are always
   * recorded in seconds, so overriding this only relabels the metric.
   */
  unit?: string;
  /** Defaults to the semconv description `"Duration of HTTP server requests."`. */
  description?: string;
  /**
   * Explicit bucket boundaries in seconds. Defaults to the semconv
   * recommended boundaries (0.005 s … 10 s). Validated at registration: must
   * be a non-empty array of finite numbers in strictly ascending order;
   * anything else warns and falls back to the semconv default boundaries.
   */
  explicitBucketBoundaries?: number[];
}

/**
 * Options for {@link StandardTracerFastifyRegisterHooks}.
 */
export interface StandardTracerFastifyRegisterHooksOptions {
  /**
   * Root path prefix(es) for API routes, as a string or an array of strings.
   * Only requests under one of these paths (a path itself or paths starting
   * with `"<rootApiPath>/"`) will be traced. Default `"/api"`.
   *
   * Each entry is normalized at registration: surrounding whitespace is
   * trimmed, a missing leading `"/"` is prepended and trailing slashes are
   * removed, with a warning. `""` (or a whitespace-only value) means `"/"`,
   * which traces every path. Duplicate normalized entries are deduplicated.
   * An empty array, or an array whose entries are all invalid, warns and falls
   * back to `["/api"]`; non-string entries warn and are ignored. A non-string,
   * non-array value warns and falls back to `"/api"`. The option never throws.
   *
   * The boundary is compared against the raw path first and, when that does
   * not match, against its percent-decoded form (the router matches encoded
   * targets by their decoded path). Malformed percent-encoding falls back to
   * the raw path (fail-open). The `url.path` attribute keeps the raw request
   * path.
   */
  rootApiPath?: string | string[];
  /**
   * Span names to skip by exact match (e.g. `"GET-/api/health"` in the
   * default `"legacy"` format, `"GET /api/health"` with
   * `spanNameFormat: "semconv"`).
   * Entries are trimmed and normalized like the span name of the selected
   * format at registration, so `"GET-/api/files/:id"` matches
   * `/api/files/:id` without manual sanitization; invalid entries are ignored
   * with a warning. Checked first, as an exact match against a `Set` built at
   * registration.
   */
  ignoreList?: string[];
  /**
   * Span names to skip when the span name **starts with** one of these strings.
   * Checked after exact match. Uses native `String.prototype.startsWith`.
   * Entries are trimmed and normalized like the span name of the selected
   * format at registration; invalid entries are ignored with a warning.
   * Example: `["GET-/api/public/"]` ignores all GET requests under that prefix.
   */
  ignoreListPrefix?: string[];
  /**
   * Span names to skip when the span name **ends with** one of these strings.
   * Checked last. Uses native `String.prototype.endsWith`.
   * Entries are trimmed and normalized like the span name of the selected
   * format at registration; invalid entries are ignored with a warning.
   * Example: `["/health", "/metrics"]` ignores all methods targeting those paths.
   */
  ignoreListSuffix?: string[];
  /**
   * Span names to trace **only when interesting** (slow-list). Matching
   * requests create no span and no request context in `onRequest`
   * (`OTelRequestSpan(req)`/`OTelRequestContext(req)` stay `undefined` in
   * handlers); a backdated `SpanKind.SERVER` span is materialized only when
   * the request takes at least `slowThresholdMs`, returns a 5xx response,
   * throws an error, is aborted or times out. The
   * `http.server.request.duration` histogram is still recorded for every
   * slow-list request. Entries are trimmed and normalized like ignore lists
   * for the selected `spanNameFormat`; invalid entries are ignored with a
   * warning. Ignore lists take precedence: a request matching both an ignore
   * list and a slow list is not traced at all (no span, no metric).
   */
  slowList?: string[];
  /**
   * Slow-list entries matched when the span name **starts with** any of these
   * strings (native `startsWith`), instead of exact matches. Same
   * normalization and precedence rules as {@link slowList}.
   */
  slowListPrefix?: string[];
  /**
   * Slow-list entries matched when the span name **ends with** any of these
   * strings (native `endsWith`). Same normalization and precedence rules as
   * {@link slowList}.
   */
  slowListSuffix?: string[];
  /**
   * Minimum request duration (milliseconds) for a slow-list request to
   * materialize its backdated span. Default `100`. Invalid values (negative,
   * non-finite or non-number) warn and fall back to `100`. Has no effect on
   * requests that are not on the slow list.
   */
  slowThresholdMs?: number;
  /**
   * Span-name policy for requests that did not match a route (e.g. 404s) in
   * the default `"legacy"` span-name format. Ignored with
   * `spanNameFormat: "semconv"`, where unmatched requests are always named
   * after the method only. Invalid values warn and fall back to `"path"`.
   *
   * - `"path"` (default): span name falls back to the sanitized request path.
   *   Unbounded span-name cardinality from scanner/probe traffic and attack
   *   payloads recorded as span names are possible; the current HTTP semantic
   *   conventions recommend a low-cardinality name when available.
   * - `"method"`: span name is the request method only (e.g. `GET`), keeping
   *   cardinality bounded. Note that `ignoreList`/`ignoreListPrefix`/
   *   `ignoreListSuffix` then match `"GET"` for unmatched requests (or
   *   `"_OTHER"` for unknown methods).
   *
   * The full request path is always kept in the `url.path` attribute.
   * Matched routes are unaffected.
   */
  unmatchedRouteSpanName?: "path" | "method";
  /**
   * Format of the HTTP span names. Default `"legacy"`.
   *
   * - `"legacy"`: `METHOD-<route>` (`GET-/api/files/_id` for
   *   `/api/files/:id`), with the sanitized request path or the method as
   *   fallback for unmatched routes (see `unmatchedRouteSpanName`).
   * - `"semconv"`: `{method} {route}` with the route template exported
   *   verbatim (`GET /api/files/:id`; `:id` and spaces are preserved
   *   end-to-end because the span is created with `StandardTracer.startSpan`'s
   *   `sanitizeSpanName: false` option, which requires
   *   `@devopsplaybook.io/otel-utils` >= 1.28.0; only ASCII control characters
   *   are stripped). Unknown methods use `HTTP` as `{method}` (the attribute
   *   stays `_OTHER` with `http.request.method_original`). Unmatched requests
   *   are named after the method only (`GET`, or `HTTP` for unknown methods)
   *   and never after the URI path.
   *
   * Ignore lists match the exported span name, so their content differs
   * between formats (`GET-/api/files/_id` versus `GET /api/files/:id`); they
   * are normalized automatically for the selected format.
   */
  spanNameFormat?: "legacy" | "semconv";
  /**
   * Additional HTTP methods to consider known, on top of the built-in set
   * (the RFC 9110 methods plus `PATCH` and `QUERY`). Entries are trimmed and
   * uppercased; invalid entries are ignored with a warning. The built-in set
   * can only be extended, never replaced, so a standard method can never
   * become `_OTHER`.
   */
  knownHttpMethods?: string[];
  /**
   * Optional {@link StandardMeter} used to record the
   * `http.server.request.duration` histogram (in seconds) for traced requests.
   * The histogram is created with the semconv unit `"s"`, the semconv
   * description and the semconv recommended explicit bucket boundaries; see
   * {@link histogramOptions} to change them.
   * Recorded attributes: `http.request.method` (normalized to `_OTHER` for
   * unknown methods), `url.scheme`, `network.protocol.version`, `http.route`
   * (only when a route matched) and `http.response.status_code`. Errors
   * recorded by `onError` add the same `error.type` as the span regardless of
   * the status code; aborted/timed-out requests carry `error.type` instead of
   * a status code. Returned 5xx responses without a recorded error carry the
   * status code as a string in `error.type`. Note that
   * {@link StandardMeter} prefixes the metric name with the service id by
   * default, so it is exported as `<SERVICE_ID>.http.server.request.duration`;
   * set {@link unprefixedMetricName} to export the exact semconv name.
   * When omitted, no metrics are recorded.
   *
   * Ownership across registrations: a traced request produces at most one
   * observation, recorded by the first registration in hook execution order
   * that traces the request and provides a `standardMeter`. A registration
   * that filters the request out never records for it, even when it has a
   * meter. Hook ordering therefore never changes where an observation is
   * attributed.
   */
  standardMeter?: StandardMeter;
  /**
   * Metadata and bucket boundaries of the `http.server.request.duration`
   * histogram. Defaults: unit `"s"`, semconv description and semconv
   * recommended boundaries. Only used when `standardMeter` is provided.
   * Values are always recorded in seconds, so changing `unit` only relabels
   * the metric.
   */
  histogramOptions?: StandardTracerFastifyHistogramOptions;
  /**
   * Export the histogram under the exact semconv name
   * `http.server.request.duration` instead of the default
   * `<SERVICE_ID>.http.server.request.duration`. Default `false` (the
   * prefixed name is kept for compatibility).
   */
  unprefixedMetricName?: boolean;
  /**
   * Fixed `server.address` / `server.port` values for the HTTP span instead of
   * deriving them from the client-controlled `Host` header (or
   * `X-Forwarded-Host` under `trustProxy`). Both fields are optional: a
   * provided field overrides that span attribute, a missing field keeps the
   * request-derived value. `url.scheme` remains request-derived.
   *
   * `address` is trimmed, must be non-empty, and has a single pair of
   * surrounding IPv6 brackets stripped (`[::1]` → `::1`). `port` must be a
   * finite integer between `0` and `65535`. Invalid values, or a non-object
   * option, warn at registration and ignore the invalid override; they never
   * throw. When omitted (default), both attributes come from the request as
   * before.
   */
  serverAddress?: StandardTracerFastifyServerAddressOptions;
  /**
   * Route templates excluded from tracing at registration, independent of the
   * span-name-based ignore and slow lists. Each entry matches a route template
   * exactly (`req.routeOptions.url`, e.g. `"/api/files/:id"`; unmatched routes
   * are never excluded) and optionally an HTTP method.
   *
   * - `route`: required, trimmed, non-empty and starting with `"/"`.
   * - `method`: optional; when omitted or `"*"`, every method on the route is
   *   excluded. Otherwise it is trimmed, uppercased, must be a valid HTTP
   *   method token, and is compared case-insensitively with the request
   *   method.
   *
   * Excluded requests produce no span, no request context, no deferred state
   * and no metric observation, and a registration that excludes a route never
   * adopts another registration's metric. Invalid entries warn and are
   * ignored; a non-array option warns and is ignored. The list is bounded and
   * never throws. Empty by default (no route is excluded).
   */
  excludeRoutes?: StandardTracerFastifyExcludeRoute[];
}

/**
 * Fixed server address/port override for HTTP spans. Each provided field
 * overrides only that span attribute.
 */
export interface StandardTracerFastifyServerAddressOptions {
  /**
   * Fixed `server.address` value. Trimmed; must be non-empty; a single pair of
   * surrounding IPv6 brackets is stripped. Invalid values warn and fall back
   * to the request-derived hostname.
   */
  address?: string;
  /**
   * Fixed `server.port` value. Must be a finite integer between `0` and
   * `65535`. Invalid values warn and fall back to the request-derived port.
   */
  port?: number;
}

/**
 * One route-template exclusion entry for `excludeRoutes`.
 */
export interface StandardTracerFastifyExcludeRoute {
  /** Exact route template to exclude (e.g. `"/api/files/:id"`). */
  route: string;
  /** Optional HTTP method to exclude; omitted or `"*"` excludes every method. */
  method?: string;
}

/**
 * Registers Fastify lifecycle hooks that automatically create and manage
 * OpenTelemetry spans for each matching API request.
 *
 * - Extracts incoming W3C trace context from request headers for distributed tracing.
 * - Creates a `SpanKind.SERVER` span named after the request:
 *   - default `"legacy"` format: `METHOD-<route>` (route template for matched
 *     routes, e.g. `GET-/api/files/_id` for `/api/files/:id`; sanitized path
 *     or method fallback when no route matched, see
 *     `unmatchedRouteSpanName`);
 *   - `spanNameFormat: "semconv"`: `{method} {route}` with the verbatim route
 *     template (`GET /api/files/:id`), `HTTP` as the method for unknown
 *     methods, and the method only for unmatched routes (never the URI path).
 *   The span carries `http.request.method`, `http.request.method_original`
 *   (unknown methods only), `url.path`, `url.scheme`, `server.address`,
 *   `server.port`, `network.protocol.version` and `http.route` (route
 *   template) attributes. `server.address`/`server.port` can be fixed with
 *   the opt-in `serverAddress` option (otherwise request-derived). Unknown
 *   HTTP methods are normalized to `_OTHER` in `http.request.method`.
 * - Sets the span status according to the current HTTP semantic conventions for
 *   server spans: unset for 1xx-4xx responses, ERROR for 5xx responses and
 *   exceptions. A span that already recorded an error is never downgraded.
 *   Returned 5xx responses without a recorded exception also carry
 *   `error.type` set to the status code as a string.
 * - Ends the span on response, handler error, client abort or connection timeout.
 * - Logs errors via the provided {@link StandardLogger} with trace context;
 *   client errors (`400 <= statusCode < 500`) are logged at warn level, every
 *   other thrown error at error level with its stack.
 * - Tracing is fail-open: a fault in any hook is caught, logged once at warn
 *   level and the request continues untraced. A span created before an
 *   `onRequest` setup failure or a slow-list materialization failure is ended
 *   (best effort) so it is not leaked.
 * - Skips OPTIONS requests, requests outside every configured `rootApiPath`
 *   prefix, and requests matched by `excludeRoutes` (exact route template,
 *   optionally per method; checked before span-name building, ignore lists and
 *   slow lists). Every `rootApiPath` boundary is matched against the raw path
 *   and, when that does not match, against its percent-decoded form; malformed
 *   encoding falls back to the raw path (fail-open).
 * - Additional filtering via `ignoreList` (exact), `ignoreListPrefix`, `ignoreListSuffix`
 *   — checked in that order with short-circuit evaluation. Ignore lists take
 *   precedence over slow lists.
 * - Slow-list requests (`slowList`, `slowListPrefix`, `slowListSuffix`) are
 *   traced lazily: `onRequest` creates no span and no request context; a
 *   backdated `SpanKind.SERVER` span is materialized (parented to the
 *   extracted caller context) only when the request takes at least
 *   `slowThresholdMs` (default 100 ms), returns a 5xx response, throws an
 *   error, is aborted or times out. The `http.server.request.duration`
 *   histogram is still recorded for every slow-list request.
 *
 * Register the hooks **once**, at the root of the Fastify instance: a second
 * registration on the same instance or on an encapsulated child of an
 * already-registered instance is ignored with a warning (detected through the
 * inherited `otelUtilsFastifyHooksRegistered` decorator). A child registered
 * before its root cannot be detected at registration time and is additionally
 * neutralized per request, so a request is never instrumented twice. Hooks
 * registered inside an encapsulated plugin only see the requests routed
 * through that plugin scope.
 *
 * **Telemetry ownership:** the first registration in hook execution order that
 * traces a request creates its span; the first tracing registration that has a
 * `standardMeter` supplies the `http.server.request.duration` histogram for it.
 * The instrument is created once per registration, with unit `s`, the semconv
 * description and the semconv recommended boundaries (see
 * `histogramOptions`), and exported under the semconv name when
 * `unprefixedMetricName` is set (default: `<SERVICE_ID>.…`).
 * A request traced only by registrations without a meter records no metric.
 * Hook ordering therefore never changes which span or observation a request
 * gets, and there is at most one observation per traced request.
 *
 * Use {@link OTelRequestContext} (or {@link OTelRequestSpan} as an explicit
 * parent) inside route handlers to attach the work of the request to the
 * HTTP span.
 *
 * @param fastify         - The Fastify instance to attach hooks to.
 * @param standardTracer  - A configured {@link StandardTracer} instance.
 * @param standardLogger  - A configured {@link StandardLogger} instance.
 * @param options         - Optional path filtering and ignore lists.
 */
export function StandardTracerFastifyRegisterHooks(
  fastify: FastifyInstance,
  standardTracer: StandardTracer,
  standardLogger: StandardLogger,
  options?: StandardTracerFastifyRegisterHooksOptions,
): void {
  const logger = standardLogger.createModuleLogger("Fastify");

  if (
    registeredFastifyInstances.has(fastify) ||
    fastify.hasDecorator(REGISTERED_DECORATOR_NAME)
  ) {
    logger.warn(
      "StandardTracerFastifyRegisterHooks is already registered on this Fastify instance or an encapsulated parent instance: ignoring the duplicate registration.",
    );
    return;
  }
  fastify.decorate(REGISTERED_DECORATOR_NAME, true);
  registeredFastifyInstances.add(fastify);

  // Validation runs once, after the duplicate-registration guard. Invalid
  // options never throw: they warn and fall back to safe defaults.
  const warn = (message: string): void => logger.warn(message);
  const spanNameFormat = resolveSpanNameFormat(options?.spanNameFormat, warn);
  const knownHttpMethods = resolveKnownHttpMethods(
    options?.knownHttpMethods,
    warn,
  );
  const { boundaries: rootApiPathBoundaries, tracesAllPaths } =
    normalizeRootApiPaths(options?.rootApiPath, warn);
  const serverAddress = resolveServerAddressOption(
    options?.serverAddress,
    warn,
  );
  const excludedRoutes = normalizeExcludeRoutes(options?.excludeRoutes, warn);
  const hasExcludedRoutes = excludedRoutes.size > 0;
  const unmatchedRouteSpanName = resolveUnmatchedRouteSpanName(
    options?.unmatchedRouteSpanName,
    warn,
  );
  const ignoreList = normalizeIgnoreList(
    options?.ignoreList,
    "ignoreList",
    spanNameFormat,
    warn,
  );
  const ignoreListPrefix = normalizeIgnoreList(
    options?.ignoreListPrefix,
    "ignoreListPrefix",
    spanNameFormat,
    warn,
  );
  const ignoreListSuffix = normalizeIgnoreList(
    options?.ignoreListSuffix,
    "ignoreListSuffix",
    spanNameFormat,
    warn,
  );
  const slowList = normalizeIgnoreList(
    options?.slowList,
    "slowList",
    spanNameFormat,
    warn,
  );
  const slowListPrefix = normalizeIgnoreList(
    options?.slowListPrefix,
    "slowListPrefix",
    spanNameFormat,
    warn,
  );
  const slowListSuffix = normalizeIgnoreList(
    options?.slowListSuffix,
    "slowListSuffix",
    spanNameFormat,
    warn,
  );
  const slowThresholdMs = resolveSlowThresholdMs(
    options?.slowThresholdMs,
    warn,
  );
  const ignoreListSet = new Set(ignoreList);
  const slowListSet = new Set(slowList);
  const histogramOptions = normalizeHistogramOptions(
    options?.histogramOptions,
    warn,
  );
  const explicitBucketBoundaries = resolveExplicitBucketBoundaries(
    histogramOptions.explicitBucketBoundaries,
    warn,
  );
  const {
    standardMeter,
    unprefixedMetricName,
  }: StandardTracerFastifyRegisterHooksOptions = options ?? {};
  const requestDurationHistogram = standardMeter?.createHistogram(
    METRIC_HTTP_SERVER_REQUEST_DURATION,
    {
      unit: histogramOptions.unit ?? HTTP_SERVER_REQUEST_DURATION_UNIT,
      description:
        histogramOptions.description ??
        HTTP_SERVER_REQUEST_DURATION_DESCRIPTION,
      advice: {
        explicitBucketBoundaries,
      },
      unprefixed: unprefixedMetricName === true,
    },
  );

  // Per-registration guard against per-request log flooding when tracing fails.
  let hookFailureLogged = false;
  const logHookFailureOnce = (hook: string, error: unknown): void => {
    if (hookFailureLogged) {
      return;
    }
    hookFailureLogged = true;
    try {
      logger.warn(
        `Tracing hook "${hook}" failed (${
          error instanceof Error ? error.message : String(error)
        }): continuing without tracing.`,
      );
    } catch {
      // A failing logger must not affect the request either.
    }
  };

  const clearRequestState = (req: FastifyRequest): void => {
    requestStates.delete(req);
    // Deprecated alias: assigning undefined avoids a V8 hidden-class
    // transition per request; the tests assert `!== undefined`.
    (req as FastifyRequestWithSpanAlias).tracerSpanApi = undefined;
  };

  interface TracedRequest {
    spanName: string;
    path: string;
    routeTemplate?: string;
    method: string;
    deferred: boolean;
  }

  // The raw path is checked first so the common case never decodes. Only when
  // it does not match is the percent-decoded form compared, because the router
  // matches encoded targets by their decoded path (`/%61pi/x` routes like
  // `/api/x`). This can only add traces, never drop a raw match.
  const matchesRootApiPath = (candidate: string): boolean => {
    for (const boundary of rootApiPathBoundaries) {
      if (
        candidate === boundary.path ||
        candidate.startsWith(boundary.pathWithSlash)
      ) {
        return true;
      }
    }
    return false;
  };

  const isPathTraced = (path: string): boolean => {
    if (tracesAllPaths || matchesRootApiPath(path)) {
      return true;
    }
    const decoded = decodePathForBoundary(path);
    return decoded !== path && matchesRootApiPath(decoded);
  };

  const isRouteExcluded = (
    routeTemplate: string | undefined,
    rawMethod: string,
  ): boolean => {
    if (!hasExcludedRoutes || !routeTemplate) {
      return false;
    }
    const methods = excludedRoutes.get(routeTemplate);
    if (!methods) {
      return false;
    }
    return (
      methods.has(EXCLUDE_ALL_METHODS) || methods.has(rawMethod.toUpperCase())
    );
  };

  const spanNameCache = new Map<string, string>();
  const getSpanName = (
    method: string,
    routeTemplate: string | undefined,
    path: string,
  ): string => {
    if (!routeTemplate) {
      return buildSpanName(
        spanNameFormat,
        method,
        routeTemplate,
        path,
        unmatchedRouteSpanName,
      );
    }
    const key = `${method}\u0000${routeTemplate}`;
    const cached = spanNameCache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const spanName = buildSpanName(
      spanNameFormat,
      method,
      routeTemplate,
      path,
      unmatchedRouteSpanName,
    );
    if (spanNameCache.size >= SPAN_NAME_CACHE_MAX_ENTRIES) {
      const oldest = spanNameCache.keys().next().value as string;
      spanNameCache.delete(oldest);
    }
    spanNameCache.set(key, spanName);
    return spanName;
  };

  const isSpanNameIgnored = (spanName: string): boolean =>
    ignoreListSet.has(spanName) ||
    ignoreListPrefix.some((p) => spanName.startsWith(p)) ||
    ignoreListSuffix.some((s) => spanName.endsWith(s));

  const isSpanNameSlowListed = (spanName: string): boolean =>
    slowListSet.has(spanName) ||
    slowListPrefix.some((p) => spanName.startsWith(p)) ||
    slowListSuffix.some((s) => spanName.endsWith(s));

  // Creates the SERVER span inside the extracted caller context so it becomes
  // a child of the caller span when the request carries a `traceparent` (or a
  // root span otherwise). `startTime` is only passed when materializing a
  // deferred slow-list span so eager spans keep their historical options.
  const startServerSpan = (
    spanName: string,
    callerContext: Context,
    startTime?: Date,
  ): Span =>
    context.with(callerContext, () =>
      standardTracer.startSpan(spanName, undefined, {
        kind: SpanKind.SERVER,
        ...(startTime ? { startTime } : {}),
        // Semconv names are kept verbatim; legacy names are already sanitized
        // by buildSpanName and keep the peer's default sanitization.
        ...(spanNameFormat === "semconv" ? { sanitizeSpanName: false } : {}),
      }),
    );

  const applyRequestAttributes = (
    span: Span,
    req: FastifyRequest,
    info: { method: string; path: string; routeTemplate?: string },
  ): void => {
    span.setAttribute(ATTR_HTTP_REQUEST_METHOD, info.method);
    if (info.method === HTTP_REQUEST_METHOD_VALUE_OTHER) {
      span.setAttribute(ATTR_HTTP_REQUEST_METHOD_ORIGINAL, req.method);
    }
    span.setAttribute(ATTR_URL_PATH, info.path);
    span.setAttribute(ATTR_URL_SCHEME, req.protocol);
    if (serverAddress.address !== undefined) {
      span.setAttribute(ATTR_SERVER_ADDRESS, serverAddress.address);
    } else if (req.hostname) {
      span.setAttribute(
        ATTR_SERVER_ADDRESS,
        normalizeServerAddress(req.hostname),
      );
    }
    if (serverAddress.port !== undefined) {
      span.setAttribute(ATTR_SERVER_PORT, serverAddress.port);
    } else if (req.port !== null) {
      span.setAttribute(ATTR_SERVER_PORT, req.port);
    }
    span.setAttribute(ATTR_NETWORK_PROTOCOL_VERSION, req.raw.httpVersion);
    if (info.routeTemplate) {
      span.setAttribute(ATTR_HTTP_ROUTE, info.routeTemplate);
    }
  };

  // Materializes a deferred slow-list request: creates the backdated SERVER
  // span (start time = request start, parented to the extracted caller
  // context), records the standard request attributes and exposes the span
  // through the request state.
  const materializeDeferredSpan = (
    req: FastifyRequest,
    state: RequestState,
  ): Span => {
    const callerContext = state.callerContext;
    const span = startServerSpan(
      state.spanName,
      callerContext,
      state.startTimeDate,
    );
    try {
      applyRequestAttributes(span, req, state);
    } catch (error) {
      try {
        span.end();
      } catch {
        // Instrumentation must never mask the original failure.
      }
      throw error;
    }
    state.span = span;
    state.context = trace.setSpan(callerContext, span);
    state.deferred = false;
    // Deprecated alias kept for consumers that reimplemented the accessor
    // (`req.tracerSpanApi` before 1.1.0); use OTelRequestSpan(req) instead.
    (req as FastifyRequestWithSpanAlias).tracerSpanApi = span;
    return span;
  };

  // Returns the span identity for a request this registration would trace, or
  // `undefined` when the request is filtered out. Used both by span creation
  // and by metric adoption so that a registration records only for requests it
  // would itself trace.
  const getTracedRequest = (req: FastifyRequest): TracedRequest | undefined => {
    if (req.method === "OPTIONS") {
      return undefined;
    }
    const path = getRequestPath(req.url);
    if (!isPathTraced(path)) {
      return undefined;
    }
    const routeTemplate = req.routeOptions.url;
    if (isRouteExcluded(routeTemplate, req.method)) {
      return undefined;
    }
    const method = normalizeHttpMethod(req.method, knownHttpMethods);
    const spanName = getSpanName(method, routeTemplate, path);
    if (isSpanNameIgnored(spanName)) {
      return undefined;
    }
    // Ignore lists take precedence: only requests that are actually traced
    // reach the slow-list check.
    return {
      spanName,
      path,
      routeTemplate,
      method,
      deferred: isSpanNameSlowListed(spanName),
    };
  };

  // Does this registration trace a request already traced by another one?
  // Derived from the captured state: no second path split or method
  // normalization. A state only exists for traced requests, so every
  // registration already skipped OPTIONS for it.
  const wouldTraceState = (req: FastifyRequest, state: RequestState): boolean =>
    isPathTraced(state.path) &&
    !isRouteExcluded(state.routeTemplate, req.method) &&
    !isSpanNameIgnored(
      getSpanName(state.method, state.routeTemplate, state.path),
    );

  const endSpan = (
    req: FastifyRequest,
    end: { statusCode?: number; errorType?: string } = {},
  ): void => {
    const state = requestStates.get(req);
    if (!state) {
      return;
    }
    const {
      startTime,
      histogram,
      method,
      routeTemplate,
      errorType: recordedErrorType,
    } = state;
    const errorRecorded = recordedErrorType !== undefined;
    try {
      // The start time is captured at request start, so a histogram always has
      // one; the observation belongs to the registration that supplied it.
      const elapsedNs = process.hrtime.bigint() - startTime;
      const durationSeconds = Number(elapsedNs) / 1e9;
      const elapsedMs = Number(elapsedNs) / 1e6;
      if (state.deferred) {
        // Slow-list request: materialize a backdated span only when it is
        // interesting — slow, aborted/timed out, a thrown error (already
        // materialized by onError) or a 5xx response. Fast 1xx-4xx responses
        // export no span.
        const interesting =
          end.errorType !== undefined ||
          errorRecorded ||
          (end.statusCode !== undefined && end.statusCode >= 500) ||
          elapsedMs >= slowThresholdMs;
        if (interesting) {
          materializeDeferredSpan(req, state);
        }
      }
      const span = state.span;
      if (span) {
        if (end.errorType) {
          span.setStatus({ code: SpanStatusCode.ERROR });
          // A specific error.type recorded by onError is never replaced by a
          // later abort/timeout; abort/timeout without a prior error keep
          // their client_abort/timeout value.
          if (!errorRecorded) {
            span.setAttribute(ATTR_ERROR_TYPE, end.errorType);
          }
        } else if (end.statusCode !== undefined) {
          // Status policy per the current OTel HTTP semantic conventions for
          // server spans: leave the status unset for 1xx-4xx, ERROR for 5xx.
          // A span on which onError already recorded an error is never
          // downgraded (defense in depth; onError set ERROR already).
          if (!errorRecorded && end.statusCode >= 500) {
            span.setStatus({ code: SpanStatusCode.ERROR });
            // Semconv: returned 5xx responses carry error.type. A specific
            // value recorded by onError is already set and must not be
            // overwritten.
            span.setAttribute(ATTR_ERROR_TYPE, String(end.statusCode));
          }
          span.setAttribute(ATTR_HTTP_RESPONSE_STATUS_CODE, end.statusCode);
        }
      }
      if (histogram) {
        const attributes: Record<string, string | number> = {
          [ATTR_HTTP_REQUEST_METHOD]: method,
          [ATTR_URL_SCHEME]: req.protocol,
          [ATTR_NETWORK_PROTOCOL_VERSION]: req.raw.httpVersion,
        };
        if (routeTemplate) {
          attributes[ATTR_HTTP_ROUTE] = routeTemplate;
        }
        if (end.errorType) {
          attributes[ATTR_ERROR_TYPE] = recordedErrorType ?? end.errorType;
        } else if (end.statusCode !== undefined) {
          attributes[ATTR_HTTP_RESPONSE_STATUS_CODE] = end.statusCode;
          if (recordedErrorType !== undefined) {
            // onError recorded a thrown error: mirror the span's error.type on
            // the metric regardless of the status code (4xx from Fastify, or
            // 2xx/3xx from a custom error handler).
            attributes[ATTR_ERROR_TYPE] = recordedErrorType;
          } else if (end.statusCode >= 500) {
            // Returned 5xx without a recorded exception: status-code default.
            attributes[ATTR_ERROR_TYPE] = String(end.statusCode);
          }
        }
        histogram.record(durationSeconds, attributes);
      }
    } finally {
      clearRequestState(req);
      state.span?.end();
    }
  };

  fastify.addHook(
    "onRequest",
    (
      req: FastifyRequest,
      _reply: FastifyReply,
      done: HookHandlerDoneFunction,
    ) => {
      let span: Span | undefined;
      try {
        // Defense in depth for a child scope registered before its root: the
        // decorator cannot detect that ordering (decorators only flow
        // downwards), so the first hook to run owns the request's span.
        const existing = requestStates.get(req);
        if (existing) {
          // A later registration may supply the meter only when it would itself
          // trace the request; a filtering registration never records for it.
          if (
            !existing.histogram &&
            requestDurationHistogram &&
            wouldTraceState(req, existing)
          ) {
            existing.histogram = requestDurationHistogram;
          }
          return;
        }
        const traced = getTracedRequest(req);
        if (!traced) {
          return;
        }
        const callerContext = propagator.extract(
          ROOT_CONTEXT,
          req.headers,
          defaultTextMapGetter,
        );
        if (traced.deferred) {
          // Slow-list request: no span and no context yet. The wall-clock and
          // monotonic start times are captured now so a materialized span is
          // backdated to the request start.
          requestStates.set(req, {
            deferred: true,
            startTime: process.hrtime.bigint(),
            startTimeDate: new Date(),
            callerContext,
            spanName: traced.spanName,
            histogram: requestDurationHistogram,
            method: traced.method,
            routeTemplate: traced.routeTemplate,
            path: traced.path,
          });
          return;
        }
        span = startServerSpan(traced.spanName, callerContext);
        applyRequestAttributes(span, req, traced);
        requestStates.set(req, {
          span,
          context: trace.setSpan(callerContext, span),
          startTime: process.hrtime.bigint(),
          callerContext,
          deferred: false,
          spanName: traced.spanName,
          histogram: requestDurationHistogram,
          method: traced.method,
          routeTemplate: traced.routeTemplate,
          path: traced.path,
        });
        // Deprecated alias kept for consumers that reimplemented the accessor
        // (`req.tracerSpanApi` before 1.1.0); use OTelRequestSpan(req) instead.
        (req as FastifyRequestWithSpanAlias).tracerSpanApi = span;
      } catch (error) {
        // End a span created before the failure; the guard keeps the hook
        // fail-open even when span.end itself throws.
        try {
          span?.end();
        } catch {
          // Instrumentation must never affect the request.
        }
        // Only clear state this registration created, never another one's.
        if (span) {
          clearRequestState(req);
        }
        logHookFailureOnce("onRequest", error);
      } finally {
        done();
      }
    },
  );

  fastify.addHook(
    "onResponse",
    (
      req: FastifyRequest,
      reply: FastifyReply,
      done: HookHandlerDoneFunction,
    ) => {
      try {
        endSpan(req, { statusCode: reply.statusCode });
      } catch (error) {
        logHookFailureOnce("onResponse", error);
      } finally {
        done();
      }
    },
  );

  fastify.addHook(
    "onError",
    (
      req: FastifyRequest,
      _reply: FastifyReply,
      error: Error,
      done: HookHandlerDoneFunction,
    ) => {
      try {
        const state = requestStates.get(req);
        if (!state) {
          return;
        }
        // A thrown error always materializes a deferred slow-list request so the
        // exception, status and log line carry the (backdated) request span.
        const span = state.span ?? materializeDeferredSpan(req, state);
        const normalizedError =
          error instanceof Error ? error : new Error(String(error));
        const errorType = getErrorType(normalizedError);
        state.errorType = errorType;
        span.setStatus({ code: SpanStatusCode.ERROR });
        span.setAttribute(ATTR_ERROR_TYPE, errorType);
        span.recordException(normalizedError);
        if (isClientError(normalizedError)) {
          logger.warn(normalizedError.message, span);
        } else {
          logger.error(normalizedError.message, normalizedError, span);
        }
      } catch (hookError) {
        logHookFailureOnce("onError", hookError);
      } finally {
        done();
      }
    },
  );

  fastify.addHook(
    "onRequestAbort",
    (req: FastifyRequest, done: HookHandlerDoneFunction) => {
      try {
        endSpan(req, { errorType: "client_abort" });
      } catch (error) {
        logHookFailureOnce("onRequestAbort", error);
      } finally {
        done();
      }
    },
  );

  fastify.addHook(
    "onTimeout",
    (
      req: FastifyRequest,
      _reply: FastifyReply,
      done: HookHandlerDoneFunction,
    ) => {
      try {
        endSpan(req, { errorType: "timeout" });
      } catch (error) {
        logHookFailureOnce("onTimeout", error);
      } finally {
        done();
      }
    },
  );
}

function resolveSpanNameFormat(
  value: unknown,
  warn: (message: string) => void,
): SpanNameFormat {
  if (value === undefined) {
    return "legacy";
  }
  if (value === "legacy" || value === "semconv") {
    return value;
  }
  warn(
    `Invalid spanNameFormat "${String(value)}": expected "legacy" or "semconv"; falling back to "legacy".`,
  );
  return "legacy";
}

function resolveKnownHttpMethods(
  value: unknown,
  warn: (message: string) => void,
): ReadonlySet<string> {
  const methods = new Set(KNOWN_HTTP_METHODS);
  if (value === undefined) {
    return methods;
  }
  if (!Array.isArray(value)) {
    warn(
      `Invalid knownHttpMethods "${String(value)}": expected an array of strings; using the built-in methods only.`,
    );
    return methods;
  }
  for (const entry of value) {
    if (typeof entry !== "string") {
      warn(
        `Invalid knownHttpMethods entry "${String(entry)}": expected a string; ignoring it.`,
      );
      continue;
    }
    const method = entry.trim().toUpperCase();
    if (!HTTP_METHOD_TOKEN_RE.test(method)) {
      warn(
        `Invalid knownHttpMethods entry "${entry}": not a valid HTTP method token; ignoring it.`,
      );
      continue;
    }
    methods.add(method);
  }
  return methods;
}

interface RootApiPathBoundary {
  path: string;
  pathWithSlash: string;
}

function normalizeRootApiPathEntry(
  value: string,
  warn: (message: string) => void,
): string {
  const trimmed = value.trim();
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const normalized = withLeadingSlash.replace(/\/+$/, "");
  const result = normalized === "" ? "/" : normalized;
  if (result !== value) {
    warn(
      `rootApiPath "${value}" was normalized to "${result}"; set the option to the normalized value to silence this warning.`,
    );
  }
  return result;
}

function normalizeRootApiPaths(
  value: unknown,
  warn: (message: string) => void,
): { boundaries: RootApiPathBoundary[]; tracesAllPaths: boolean } {
  let normalizedPaths: string[];
  if (value === undefined) {
    normalizedPaths = [DEFAULT_ROOT_API_PATH];
  } else if (typeof value === "string") {
    normalizedPaths = [normalizeRootApiPathEntry(value, warn)];
  } else if (Array.isArray(value)) {
    normalizedPaths = [];
    const seen = new Set<string>();
    for (const entry of value) {
      if (typeof entry !== "string") {
        warn(
          `Invalid rootApiPath entry "${String(entry)}": expected a string; ignoring it.`,
        );
        continue;
      }
      const result = normalizeRootApiPathEntry(entry, warn);
      if (!seen.has(result)) {
        seen.add(result);
        normalizedPaths.push(result);
      }
    }
    if (normalizedPaths.length === 0) {
      warn(
        `Invalid rootApiPath "${String(value)}": expected a non-empty string or an array with at least one valid string; falling back to "${DEFAULT_ROOT_API_PATH}".`,
      );
      normalizedPaths = [DEFAULT_ROOT_API_PATH];
    }
  } else {
    warn(
      `Invalid rootApiPath "${String(value)}": expected a string or an array of strings; falling back to "${DEFAULT_ROOT_API_PATH}".`,
    );
    normalizedPaths = [DEFAULT_ROOT_API_PATH];
  }

  const boundaries: RootApiPathBoundary[] = [];
  let tracesAllPaths = false;
  for (const path of normalizedPaths) {
    if (path === "/") {
      tracesAllPaths = true;
      continue;
    }
    boundaries.push({ path, pathWithSlash: `${path}/` });
  }
  return { boundaries, tracesAllPaths };
}

interface NormalizedServerAddress {
  address?: string;
  port?: number;
}

function resolveServerAddressOption(
  value: unknown,
  warn: (message: string) => void,
): NormalizedServerAddress {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    warn(
      `Invalid serverAddress "${String(value)}": expected an object with optional address and port; ignoring the override.`,
    );
    return {};
  }
  const raw = value as { address?: unknown; port?: unknown };
  const result: NormalizedServerAddress = {};
  if (raw.address !== undefined) {
    if (typeof raw.address !== "string") {
      warn(
        `Invalid serverAddress.address "${String(raw.address)}": expected a non-empty string; ignoring the address override.`,
      );
    } else {
      const trimmed = raw.address.trim();
      if (trimmed === "") {
        warn(
          `Invalid serverAddress.address "${raw.address}": expected a non-empty string; ignoring the address override.`,
        );
      } else {
        result.address = normalizeServerAddress(trimmed);
      }
    }
  }
  if (raw.port !== undefined) {
    const port = raw.port;
    if (
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      port < 0 ||
      port > 65535
    ) {
      warn(
        `Invalid serverAddress.port "${String(port)}": expected an integer between 0 and 65535; ignoring the port override.`,
      );
    } else {
      result.port = port;
    }
  }
  return result;
}

function normalizeExcludeRoutes(
  value: unknown,
  warn: (message: string) => void,
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  if (value === undefined) {
    return result;
  }
  if (!Array.isArray(value)) {
    warn(
      `Invalid excludeRoutes "${String(value)}": expected an array of { route, method? } objects; ignoring the option.`,
    );
    return result;
  }
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      warn(
        `Invalid excludeRoutes entry "${String(entry)}": expected an object with a route string; ignoring it.`,
      );
      continue;
    }
    const raw = entry as { route?: unknown; method?: unknown };
    if (typeof raw.route !== "string") {
      warn(
        `Invalid excludeRoutes entry route "${String(raw.route)}": expected a non-empty string starting with "/"; ignoring it.`,
      );
      continue;
    }
    const route = raw.route.trim();
    if (route === "" || !route.startsWith("/")) {
      warn(
        `Invalid excludeRoutes entry route "${raw.route}": expected a non-empty string starting with "/"; ignoring it.`,
      );
      continue;
    }
    let method = EXCLUDE_ALL_METHODS;
    if (raw.method !== undefined) {
      if (typeof raw.method !== "string") {
        warn(
          `Invalid excludeRoutes entry method "${String(raw.method)}": expected a valid HTTP method or "*"; ignoring the entry.`,
        );
        continue;
      }
      const normalizedMethod = raw.method.trim().toUpperCase();
      if (normalizedMethod !== EXCLUDE_ALL_METHODS) {
        if (
          normalizedMethod === "" ||
          !HTTP_METHOD_TOKEN_RE.test(normalizedMethod)
        ) {
          warn(
            `Invalid excludeRoutes entry method "${raw.method}": expected a valid HTTP method or "*"; ignoring the entry.`,
          );
          continue;
        }
        method = normalizedMethod;
      }
    }
    const methods = result.get(route);
    if (methods) {
      methods.add(method);
    } else {
      result.set(route, new Set([method]));
    }
  }
  return result;
}

function resolveUnmatchedRouteSpanName(
  value: unknown,
  warn: (message: string) => void,
): UnmatchedRouteSpanName {
  if (value === undefined) {
    return "path";
  }
  if (value === "path" || value === "method") {
    return value;
  }
  warn(
    `Invalid unmatchedRouteSpanName "${String(value)}": expected "path" or "method"; falling back to "path".`,
  );
  return "path";
}

function resolveSlowThresholdMs(
  value: unknown,
  warn: (message: string) => void,
): number {
  if (value === undefined) {
    return DEFAULT_SLOW_LIST_THRESHOLD_MS;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    warn(
      `Invalid slowThresholdMs "${String(value)}": expected a non-negative number; falling back to ${DEFAULT_SLOW_LIST_THRESHOLD_MS}.`,
    );
    return DEFAULT_SLOW_LIST_THRESHOLD_MS;
  }
  return value;
}

function normalizeHistogramOptions(
  value: unknown,
  warn: (message: string) => void,
): StandardTracerFastifyHistogramOptions {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    warn(
      `Invalid histogramOptions "${String(value)}": expected an object; using the defaults.`,
    );
    return {};
  }
  return value as StandardTracerFastifyHistogramOptions;
}

function isValidExplicitBucketBoundaries(value: unknown): value is number[] {
  if (!Array.isArray(value) || value.length === 0) {
    return false;
  }
  let previous = -Infinity;
  for (const entry of value) {
    if (
      typeof entry !== "number" ||
      !Number.isFinite(entry) ||
      entry <= previous
    ) {
      return false;
    }
    previous = entry;
  }
  return true;
}

function resolveExplicitBucketBoundaries(
  value: unknown,
  warn: (message: string) => void,
): number[] {
  if (isValidExplicitBucketBoundaries(value)) {
    return [...value];
  }
  if (value !== undefined) {
    warn(
      `Invalid histogramOptions.explicitBucketBoundaries "${String(value)}": expected a non-empty array of finite numbers in strictly ascending order; falling back to the default boundaries.`,
    );
  }
  return [...DEFAULT_HTTP_SERVER_REQUEST_DURATION_BUCKET_BOUNDARIES];
}

function normalizeIgnoreList(
  value: unknown,
  optionName: string,
  format: SpanNameFormat,
  warn: (message: string) => void,
): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    warn(
      `Invalid ${optionName} "${String(value)}": expected an array of strings; ignoring the option.`,
    );
    return [];
  }
  const normalized: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      warn(
        `Invalid ${optionName} entry "${String(entry)}": expected a string; ignoring it.`,
      );
      continue;
    }
    const trimmed = entry.trim();
    if (trimmed === "") {
      warn(
        `Invalid ${optionName} entry "${entry}": empty after trimming; ignoring it.`,
      );
      continue;
    }
    const spanName =
      format === "semconv"
        ? sanitizeSemconvSpanName(trimmed)
        : sanitizeSpanName(trimmed);
    if (spanName === "") {
      warn(
        `Invalid ${optionName} entry "${entry}": empty after normalization; ignoring it.`,
      );
      continue;
    }
    normalized.push(spanName);
  }
  return normalized;
}

function buildSpanName(
  format: SpanNameFormat,
  method: string,
  routeTemplate: string | undefined,
  path: string,
  unmatchedRouteSpanName: UnmatchedRouteSpanName,
): string {
  if (format === "semconv") {
    const spanMethod =
      method === HTTP_REQUEST_METHOD_VALUE_OTHER
        ? SEMCONV_UNKNOWN_METHOD_SPAN_NAME
        : method;
    return sanitizeSemconvSpanName(
      routeTemplate ? `${spanMethod} ${routeTemplate}` : spanMethod,
    );
  }
  if (routeTemplate) {
    return sanitizeSpanName(`${method}-${routeTemplate}`);
  }
  return unmatchedRouteSpanName === "method"
    ? sanitizeSpanName(method)
    : sanitizeSpanName(`${method}-${path}`);
}

function sanitizeSemconvSpanName(name: string): string {
  return name.replace(SPAN_NAME_CONTROL_CHARS_RE, "");
}

function normalizeServerAddress(hostname: string): string {
  return hostname.replace(IPV6_BRACKET_RE, "$1");
}

/**
 * Maps the request method to its `http.request.method` semconv value: known
 * methods (built-in RFC 9110 methods plus `PATCH`/`QUERY`, extended by
 * `knownHttpMethods`) are recorded as-is, anything else as `_OTHER` to keep
 * the attribute (and span-name) cardinality bounded.
 */
function normalizeHttpMethod(
  method: string,
  knownMethods: ReadonlySet<string>,
): string {
  return knownMethods.has(method) ? method : HTTP_REQUEST_METHOD_VALUE_OTHER;
}

/**
 * Extracts the pathname from a request target. Origin-form targets
 * (`/path?query`, virtually all traffic) are split directly; absolute-form
 * targets (e.g. `GET http://host/path HTTP/1.1`, allowed by HTTP/1.1 but rare
 * in practice) are parsed with the URL parser. Unparseable targets cannot
 * reach this function: the HTTP parser rejects them before the hooks run, and
 * a residual parse failure is caught by the fail-open `onRequest` guard.
 */
function getRequestPath(url: string): string {
  if (url.startsWith("/")) {
    const queryIndex = url.indexOf("?");
    return queryIndex === -1 ? url : url.slice(0, queryIndex);
  }
  return new URL(url, INTERNAL_URL_BASE).pathname;
}

/**
 * Decodes a request path for the `rootApiPath` boundary comparison only. The
 * router matches percent-encoded targets by their decoded form, so an encoded
 * prefix segment (e.g. `/%61pi/x`) must be classified like its decoded path.
 * Returns the raw path unchanged when it has no escapes or the encoding is
 * malformed (fail-open); the recorded `url.path` keeps the raw request path.
 */
function decodePathForBoundary(path: string): string {
  if (!path.includes("%")) {
    return path;
  }
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function isClientError(error: Error): boolean {
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return (
    typeof statusCode === "number" && statusCode >= 400 && statusCode < 500
  );
}

/**
 * Low-cardinality `error.type` value: the error name when it is not the
 * generic `Error`, otherwise its `code` (e.g. `FST_ERR_VALIDATION` for Fastify
 * validation errors), otherwise `"Error"`.
 */
function getErrorType(error: Error): string {
  if (error.name && error.name !== "Error") {
    return error.name;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && code !== "") {
    return code;
  }
  return "Error";
}

/**
 * Retrieves the OpenTelemetry span associated with a Fastify request.
 *
 * The span is created during the `onRequest` hook and stored, with the rest of
 * the per-request state, in an internal `WeakMap` keyed on the request object.
 * Returns `undefined` when no span exists (e.g., the request was skipped by
 * filtering) or once the span ended.
 *
 * Use it to parent spans created in route handlers:
 * `standardTracer.startSpan("my-work", OTelRequestSpan(req))`.
 *
 * @param req - The Fastify request object.
 * @returns The active span, or `undefined` if no span was created for this request.
 */
export function OTelRequestSpan(req: FastifyRequest): Span | undefined {
  return requestStates.get(req)?.span;
}

/**
 * Retrieves the OpenTelemetry context associated with a Fastify request.
 *
 * The context holds the incoming W3C trace context with the HTTP request span
 * set as the active span, so spans created inside
 * `context.with(OTelRequestContext(req), () => ...)` become children of the
 * HTTP span. Returns `undefined` when no span was created (skipped request)
 * or once the span ended.
 *
 * @param req - The Fastify request object.
 * @returns The request context, or `undefined` if no span was created for this request.
 */
export function OTelRequestContext(req: FastifyRequest): Context | undefined {
  return requestStates.get(req)?.context;
}
