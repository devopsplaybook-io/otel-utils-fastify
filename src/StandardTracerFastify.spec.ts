import Fastify, { FastifyInstance } from "fastify";
import http from "node:http";
import net, { AddressInfo } from "node:net";
import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import {
  StandardTracerFastifyRegisterHooks,
  StandardTracerFastifyRegisterHooksOptions,
  OTelRequestSpan,
  OTelRequestContext,
} from "./StandardTracerFastify";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createMockSpan() {
  return {
    setAttribute: jest.fn().mockReturnThis(),
    setStatus: jest.fn().mockReturnThis(),
    end: jest.fn(),
    recordException: jest.fn(),
  };
}

function createMockTracer(mockSpan: ReturnType<typeof createMockSpan>) {
  return { startSpan: jest.fn().mockReturnValue(mockSpan) };
}

function createMockLogger() {
  return {
    createModuleLogger: jest.fn().mockReturnValue({
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    }),
  };
}

function createMockMeter() {
  const histogram = { record: jest.fn() };
  return {
    createHistogram: jest.fn().mockReturnValue(histogram),
    histogram,
  };
}

interface BuildAppOverrides {
  tracer?: unknown;
  logger?: unknown;
}

/** Build a Fastify app with hooks registered and a few test routes. */
function buildApp(
  options?: StandardTracerFastifyRegisterHooksOptions,
  fastifyOptions?: { connectionTimeout?: number; trustProxy?: boolean },
  overrides?: BuildAppOverrides,
) {
  const mockSpan = createMockSpan();
  const mockTracer = createMockTracer(mockSpan);
  const mockLogger = createMockLogger();

  const app = Fastify(fastifyOptions);

  app.get("/api/test", async () => ({ ok: true }));
  app.get("/api/status", async (_req, res) =>
    res.status(400).send({ error: "bad" }),
  );
  app.get("/api/server-error", async (_req, res) =>
    res.status(500).send({ error: "boom" }),
  );
  app.get("/api/error-test", async () => {
    throw new Error("test error");
  });
  app.get("/api/throw-string", async () => {
    throw "string error";
  });
  app.get("/api/forbidden", async () => {
    throw Object.assign(new Error("forbidden"), { statusCode: 403 });
  });
  app.get("/api/unavailable", async () => {
    throw Object.assign(new Error("unavailable"), { statusCode: 503 });
  });
  app.get("/api/validation-error", async () => {
    throw Object.assign(new Error("validation failed"), {
      code: "FST_ERR_VALIDATION",
      statusCode: 400,
    });
  });
  app.get("/api/redirect-error", async () => {
    throw Object.assign(new Error("redirect failure"), { statusCode: 302 });
  });
  app.get("/api/created-error", async () => {
    throw Object.assign(new Error("created failure"), { statusCode: 201 });
  });
  app.get("/api/custom-name-error", async () => {
    throw Object.assign(new Error("custom failure"), { name: "CustomError" });
  });
  app.get("/api/empty-name-error", async () => {
    throw Object.assign(new Error("empty name"), { name: "", code: "MY_CODE" });
  });
  app.get("/api/empty-code-error", async () => {
    throw Object.assign(new Error("empty code"), { name: "", code: "" });
  });
  app.get("/api/hang", async () => new Promise(() => {}));
  app.get("/api/files/:id", async () => ({ ok: true }));
  app.get("/api/echo", async (req, res) => {
    const span = OTelRequestSpan(req);
    return res.send({ hasSpan: !!span });
  });
  app.options("/api/echo", async (req, res) => {
    const span = OTelRequestSpan(req);
    return res.send({ hasSpan: !!span });
  });
  app.get("/api/context", async (req, res) => {
    const span = OTelRequestSpan(req);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const alias = (req as any).tracerSpanApi;
    return res.send({
      hasSpan: !!span,
      hasAlias: alias !== undefined,
      aliasEqualsSpan: !!span && alias === span,
      hasContext: !!OTelRequestContext(req),
    });
  });
  app.get("/api/pub/health", async () => ({ ok: true }));
  app.get("/api/pub/metrics", async () => ({ ok: true }));
  app.get("/api/health", async () => ({ ok: true }));

  StandardTracerFastifyRegisterHooks(
    app,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (overrides?.tracer ?? mockTracer) as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (overrides?.logger ?? mockLogger) as any,
    options,
  );

  return { app, mockSpan, mockTracer, mockLogger };
}

/** Poll an assertion until it passes or the timeout is reached. */
async function waitFor(assertion: () => void, timeoutMs = 3000) {
  const start = Date.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() - start > timeoutMs) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ host: "127.0.0.1", port: 0 });
  return (app.server.address() as AddressInfo).port;
}

/**
 * Injects a request with an unknown method. PROPFIND is a valid IANA method
 * outside Fastify's `HTTPMethods` union, which only types `inject`'s method.
 */
function injectUnknownMethod(app: FastifyInstance, url: string) {
  return app.inject({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    method: "PROPFIND" as any,
    url,
  });
}

/** Warning messages recorded by the mock registration logger. */
function warningsOf(mockLogger: ReturnType<typeof createMockLogger>): string[] {
  const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
  return moduleLogger.warn.mock.calls.map((call: unknown[]) => String(call[0]));
}

// ---------------------------------------------------------------------------
// Request filtering
// ---------------------------------------------------------------------------

describe("request filtering", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("skips OPTIONS requests", async () => {
    const { app, mockTracer } = buildApp();
    await app.inject({ method: "OPTIONS", url: "/api/test" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("skips requests outside rootApiPath", async () => {
    const { app, mockTracer } = buildApp({ rootApiPath: "/api/v2" });
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("traces requests inside rootApiPath", async () => {
    const { app, mockTracer } = buildApp({ rootApiPath: "/api/v2" });
    app.get("/api/v2/data", async () => ({ ok: true }));
    await app.inject({ method: "GET", url: "/api/v2/data" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/v2/data",
      undefined,
      { kind: SpanKind.SERVER },
    );
  });

  test("does not trace paths sharing the root path prefix only", async () => {
    const { app, mockTracer } = buildApp();
    await app.inject({ method: "GET", url: "/apiary/x" });
    await app.inject({ method: "GET", url: "/apiv2" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("traces the root path itself", async () => {
    const { app, mockTracer } = buildApp({ rootApiPath: "/api/test" });
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
  });

  test("traces the root path itself (default rootApiPath)", async () => {
    const { app, mockTracer } = buildApp();
    app.get("/api", async () => ({ ok: true }));
    await app.inject({ method: "GET", url: "/api" });
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
  });

  test("traces every path when rootApiPath is /", async () => {
    const { app, mockTracer } = buildApp({ rootApiPath: "/" });
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
  });

  test("traces an encoded prefix segment via its decoded route", async () => {
    const { app, mockTracer, mockSpan } = buildApp();
    const res = await app.inject({ method: "GET", url: "/%61pi/test" });
    expect(res.statusCode).toBe(200);
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/test",
      undefined,
      { kind: SpanKind.SERVER },
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "url.path",
      "/%61pi/test",
    );
  });

  test("traces an encoded-slash target that decodes under rootApiPath", async () => {
    const { app, mockTracer, mockSpan } = buildApp();
    const res = await app.inject({ method: "GET", url: "/api%2Ftest" });
    expect(res.statusCode).toBe(404);
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api_2Ftest",
      undefined,
      { kind: SpanKind.SERVER },
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "url.path",
      "/api%2Ftest",
    );
  });

  test("does not trace an encoded target decoding outside rootApiPath", async () => {
    const { app, mockTracer } = buildApp();
    await app.inject({ method: "GET", url: "/%61piary/x" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("handles malformed percent-encoding fail-open", async () => {
    const mockSpan = createMockSpan();
    const mockTracer = createMockTracer(mockSpan);
    const mockLogger = createMockLogger();
    const app = Fastify();
    app.get("/api/test", async () => ({ ok: true }));
    // Fastify rejects a malformed target before hooks run, so simulate a URL
    // rewritten by an earlier hook (the only way it reaches the boundary check).
    app.addHook("onRequest", async (req) => {
      req.raw.url = "/api%2";
    });
    StandardTracerFastifyRegisterHooks(
      app,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockTracer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockLogger as any,
      {},
    );
    const res = await app.inject({ method: "GET", url: "/api/test" });
    expect(res.statusCode).toBe(200);
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("skips requests matching exact ignoreList", async () => {
    const { app, mockTracer } = buildApp({ ignoreList: ["GET-/api/test"] });
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("traces requests not in ignoreList", async () => {
    const { app, mockTracer } = buildApp({ ignoreList: ["GET-/api/other"] });
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).toHaveBeenCalled();
  });

  test("skips parameterized routes matching the sanitized ignoreList entry", async () => {
    const { app, mockTracer } = buildApp({
      ignoreList: ["GET-/api/files/_id"],
    });
    await app.inject({ method: "GET", url: "/api/files/123" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("skips requests matching ignoreListPrefix", async () => {
    const { app, mockTracer } = buildApp({
      ignoreListPrefix: ["GET-/api/pub"],
    });
    await app.inject({ method: "GET", url: "/api/pub/health" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("skips requests matching ignoreListPrefix (nested path)", async () => {
    const { app, mockTracer } = buildApp({
      ignoreListPrefix: ["GET-/api/pub"],
    });
    await app.inject({ method: "GET", url: "/api/pub/metrics" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("does not skip requests not matching ignoreListPrefix", async () => {
    const { app, mockTracer } = buildApp({
      ignoreListPrefix: ["GET-/api/private"],
    });
    await app.inject({ method: "GET", url: "/api/pub/health" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/pub/health",
      undefined,
      { kind: SpanKind.SERVER },
    );
  });

  test("skips requests matching ignoreListSuffix", async () => {
    const { app, mockTracer } = buildApp({
      ignoreListSuffix: ["/health"],
    });
    await app.inject({ method: "GET", url: "/api/health" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("does not skip requests not matching ignoreListSuffix", async () => {
    const { app, mockTracer } = buildApp({
      ignoreListSuffix: ["/other"],
    });
    await app.inject({ method: "GET", url: "/api/health" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/health",
      undefined,
      { kind: SpanKind.SERVER },
    );
  });

  test("skips when exact match takes priority over prefix", async () => {
    const { app, mockTracer } = buildApp({
      ignoreList: ["GET-/api/test"],
      ignoreListPrefix: ["GET-/api/other"],
    });
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("traces when no ignore list matches", async () => {
    const { app, mockTracer } = buildApp({
      ignoreList: ["GET-/api/health"],
      ignoreListPrefix: ["GET-/api/pub"],
      ignoreListSuffix: ["/metrics"],
    });
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/test",
      undefined,
      { kind: SpanKind.SERVER },
    );
  });

  test("traces absolute-form request targets", async () => {
    const { app, mockTracer, mockSpan } = buildApp();
    const port = await listen(app);
    try {
      const response = await new Promise<string>((resolve) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.write(
            "GET http://example.com/api/abs HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n",
          );
        });
        let data = "";
        socket.on("data", (chunk) => {
          data += chunk.toString();
        });
        socket.on("close", () => resolve(data));
        socket.on("error", () => resolve(data));
      });
      expect(response.split("\r\n")[0]).toContain("404");
      await waitFor(() => {
        expect(mockSpan.end).toHaveBeenCalledTimes(1);
      });
      expect(mockTracer.startSpan).toHaveBeenCalledWith(
        "GET-/api/abs",
        undefined,
        { kind: SpanKind.SERVER },
      );
      expect(mockSpan.setAttribute).toHaveBeenCalledWith(
        "url.path",
        "/api/abs",
      );
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Span lifecycle
// ---------------------------------------------------------------------------

describe("span lifecycle", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("creates span with method-path name on onRequest", async () => {
    const { app, mockTracer } = buildApp();
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/test",
      undefined,
      { kind: SpanKind.SERVER },
    );
  });

  test("uses the route template for parameterized routes", async () => {
    const { app, mockTracer, mockSpan } = buildApp();
    await app.inject({ method: "GET", url: "/api/files/123" });
    await app.inject({ method: "GET", url: "/api/files/987" });
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(2);
    expect(mockTracer.startSpan).toHaveBeenNthCalledWith(
      1,
      "GET-/api/files/_id",
      undefined,
      { kind: SpanKind.SERVER },
    );
    expect(mockTracer.startSpan).toHaveBeenNthCalledWith(
      2,
      "GET-/api/files/_id",
      undefined,
      { kind: SpanKind.SERVER },
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.route",
      "/api/files/:id",
    );
  });

  test("falls back to the path for unmatched routes", async () => {
    const { app, mockTracer, mockSpan } = buildApp();
    const res = await app.inject({ method: "GET", url: "/api/unknown/42" });
    expect(res.statusCode).toBe(404);
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/unknown/42",
      undefined,
      { kind: SpanKind.SERVER },
    );
    expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
      "http.route",
      expect.anything(),
    );
  });

  test("strips query string from span name", async () => {
    const { app, mockTracer, mockSpan } = buildApp();
    await app.inject({ method: "GET", url: "/api/files/123?token=secret" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/files/_id",
      undefined,
      { kind: SpanKind.SERVER },
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "url.path",
      "/api/files/123",
    );
    expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
      "url.query",
      expect.anything(),
    );
  });

  test("sets http.request_method attribute", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({ method: "POST", url: "/api/test" });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.request.method",
      "POST",
    );
  });

  test("sets url.path attribute", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("url.path", "/api/test");
  });

  test("leaves span status unset and ends span on success response", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockSpan.setStatus).not.toHaveBeenCalled();
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.response.status_code",
      200,
    );
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  test("leaves span status unset on 4xx response", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({ method: "GET", url: "/api/status" });
    expect(mockSpan.setStatus).not.toHaveBeenCalled();
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.response.status_code",
      400,
    );
    expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
      "error.type",
      expect.anything(),
    );
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  test("sets ERROR status and error.type on 5xx response", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({ method: "GET", url: "/api/server-error" });
    expect(mockSpan.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
    });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.response.status_code",
      500,
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("error.type", "500");
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  test("keeps the specific error.type on a thrown 5xx response", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({ method: "GET", url: "/api/error-test" });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("error.type", "Error");
    expect(mockSpan.setAttribute).not.toHaveBeenCalledWith("error.type", "500");
  });

  test("keeps the recorded error when the error handler answers 2xx", async () => {
    const { app, mockSpan, mockLogger } = buildApp();
    app.setErrorHandler((_error, _req, reply) => {
      reply.status(200).send({ swallowed: true });
    });
    const res = await app.inject({ method: "GET", url: "/api/error-test" });
    expect(res.statusCode).toBe(200);
    expect(mockSpan.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
    });
    expect(mockSpan.setStatus).not.toHaveBeenCalledWith({
      code: SpanStatusCode.OK,
    });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("error.type", "Error");
    expect(mockSpan.recordException).toHaveBeenCalledWith(expect.any(Error));
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.response.status_code",
      200,
    );
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.error).toHaveBeenCalledTimes(1);
  });

  test("records exception on handler error", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({ method: "GET", url: "/api/error-test" });
    expect(mockSpan.recordException).toHaveBeenCalledWith(expect.any(Error));
    expect(mockSpan.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
    });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("error.type", "Error");
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  test("normalizes thrown non-Error values", async () => {
    const { app, mockSpan, mockLogger } = buildApp();
    await app.inject({ method: "GET", url: "/api/throw-string" });
    expect(mockSpan.recordException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "string error" }),
    );
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.error).toHaveBeenCalledWith(
      "string error",
      expect.any(Error),
      expect.any(Object),
    );
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  test("logger.error is called on handler error", async () => {
    const { app, mockLogger } = buildApp();
    await app.inject({ method: "GET", url: "/api/error-test" });
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.error).toHaveBeenCalledWith(
      "test error",
      expect.any(Error),
      expect.any(Object),
    );
    expect(moduleLogger.warn).not.toHaveBeenCalled();
  });

  test("logs 4xx client errors at warn level without the error object", async () => {
    const { app, mockLogger, mockSpan } = buildApp();
    await app.inject({ method: "GET", url: "/api/forbidden" });
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.warn).toHaveBeenCalledWith("forbidden", mockSpan);
    expect(moduleLogger.error).not.toHaveBeenCalled();
  });

  test("logs errors with a 5xx statusCode at error level", async () => {
    const { app, mockLogger } = buildApp();
    await app.inject({ method: "GET", url: "/api/unavailable" });
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.error).toHaveBeenCalledWith(
      "unavailable",
      expect.any(Error),
      expect.any(Object),
    );
    expect(moduleLogger.warn).not.toHaveBeenCalled();
  });

  test.each([
    ["/api/created-error", "created failure"],
    ["/api/redirect-error", "redirect failure"],
  ])(
    "logs a thrown 2xx/3xx statusCode error at error level with the stack (%s)",
    async (url, message) => {
      const { app, mockLogger, mockSpan } = buildApp();
      await app.inject({ method: "GET", url });
      const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
      expect(moduleLogger.error).toHaveBeenCalledWith(
        message,
        expect.any(Error),
        mockSpan,
      );
      expect(moduleLogger.warn).not.toHaveBeenCalled();
    },
  );

  test("uses error.code as error.type for Fastify-generated errors", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({ method: "GET", url: "/api/validation-error" });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "error.type",
      "FST_ERR_VALIDATION",
    );
  });

  test("uses a specific error name as error.type when not generic", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({ method: "GET", url: "/api/custom-name-error" });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "error.type",
      "CustomError",
    );
  });

  test("falls back to error.code when the error name is empty", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({ method: "GET", url: "/api/empty-name-error" });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("error.type", "MY_CODE");
  });

  test("falls back to Error when name and code are empty", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({ method: "GET", url: "/api/empty-code-error" });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("error.type", "Error");
  });

  test("does not log when the erroring request is not traced", async () => {
    const { app, mockLogger, mockTracer } = buildApp({
      ignoreList: ["GET-/api/error-test"],
    });
    const res = await app.inject({ method: "GET", url: "/api/error-test" });
    expect(res.statusCode).toBe(500);
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.error).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// HTTP server attributes (M2)
// ---------------------------------------------------------------------------

describe("HTTP server span attributes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("records url.scheme, server.address, server.port and network.protocol.version", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({
      method: "GET",
      url: "/api/test",
      headers: { host: "example.com:8080" },
    });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("url.scheme", "http");
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "server.address",
      "example.com",
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("server.port", 8080);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "network.protocol.version",
      "1.1",
    );
  });

  test("honours trustProxy for url.scheme, server.address and server.port", async () => {
    const { app, mockSpan } = buildApp(undefined, { trustProxy: true });
    await app.inject({
      method: "GET",
      url: "/api/test",
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "api.example.com:8443",
      },
    });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("url.scheme", "https");
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "server.address",
      "api.example.com",
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("server.port", 8443);
  });

  test("strips IPv6 brackets from server.address", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({
      method: "GET",
      url: "/api/test",
      headers: { host: "[::1]:8080" },
    });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("server.address", "::1");
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("server.port", 8080);
  });

  test("strips IPv6 brackets from a full IPv6 address", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({
      method: "GET",
      url: "/api/test",
      headers: { host: "[2001:db8::1]:9090" },
    });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "server.address",
      "2001:db8::1",
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("server.port", 9090);
  });

  test("omits server.address and server.port for an HTTP/1.0 request without Host", async () => {
    const { app, mockSpan } = buildApp();
    const port = await listen(app);
    try {
      const response = await new Promise<string>((resolve) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.write("GET /api/test HTTP/1.0\r\n\r\n");
        });
        let data = "";
        socket.on("data", (chunk) => {
          data += chunk.toString();
        });
        socket.on("close", () => resolve(data));
        socket.on("error", () => resolve(data));
      });
      expect(response.split("\r\n")[0]).toContain("200");
      await waitFor(() => {
        expect(mockSpan.end).toHaveBeenCalledTimes(1);
      });
      expect(mockSpan.setAttribute).toHaveBeenCalledWith("url.scheme", "http");
      expect(mockSpan.setAttribute).toHaveBeenCalledWith(
        "network.protocol.version",
        "1.0",
      );
      expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
        "server.address",
        expect.anything(),
      );
      expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
        "server.port",
        expect.anything(),
      );
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// HTTP method normalization (L4)
// ---------------------------------------------------------------------------

describe("HTTP method normalization", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("normalizes an unknown method to _OTHER and records the original", async () => {
    const { app, mockTracer, mockSpan } = buildApp();
    const res = await injectUnknownMethod(app, "/api/test");
    expect(res.statusCode).toBe(404);
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "_OTHER-/api/test",
      undefined,
      { kind: SpanKind.SERVER },
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.request.method",
      "_OTHER",
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.request.method_original",
      "PROPFIND",
    );
  });

  test("uses _OTHER as the span name for unmatched requests with the method policy", async () => {
    const { app, mockTracer } = buildApp({
      unmatchedRouteSpanName: "method",
    });
    await injectUnknownMethod(app, "/api/unknown");
    expect(mockTracer.startSpan).toHaveBeenCalledWith("_OTHER", undefined, {
      kind: SpanKind.SERVER,
    });
  });

  test("does not record http.request.method_original for known methods", async () => {
    const { app, mockSpan } = buildApp();
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
      "http.request.method_original",
      expect.anything(),
    );
  });

  test("records QUERY as a known method", async () => {
    const { app, mockTracer, mockSpan } = buildApp();
    app.route({
      method: "QUERY",
      url: "/api/query/:id",
      handler: async () => ({ ok: true }),
    });
    const res = await app.inject({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      method: "QUERY" as any,
      url: "/api/query/7",
      payload: "{}",
      headers: { "content-type": "application/json" },
    });
    expect(res.statusCode).toBe(200);
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "QUERY-/api/query/_id",
      undefined,
      { kind: SpanKind.SERVER },
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.request.method",
      "QUERY",
    );
    expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
      "http.request.method_original",
      expect.anything(),
    );
  });

  test("knownHttpMethods extends the known set (trimmed and uppercased)", async () => {
    const { app, mockTracer, mockSpan } = buildApp({
      knownHttpMethods: [" propfind ", "PROPFIND"],
    });
    await injectUnknownMethod(app, "/api/unknown");
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.request.method",
      "PROPFIND",
    );
    expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
      "http.request.method_original",
      expect.anything(),
    );
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "PROPFIND-/api/unknown",
      undefined,
      { kind: SpanKind.SERVER },
    );
  });

  test("ignores invalid knownHttpMethods entries with a warning", async () => {
    const { app, mockSpan, mockLogger } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      knownHttpMethods: [42, "", "BAD METHOD", "PROPFIND"] as any,
    });
    await injectUnknownMethod(app, "/api/unknown");
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.request.method",
      "PROPFIND",
    );
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.warn).toHaveBeenCalledTimes(3);
    for (const call of moduleLogger.warn.mock.calls) {
      expect(call[0]).toContain("knownHttpMethods");
    }
  });

  test("warns and uses the built-in set for a non-array knownHttpMethods", async () => {
    const { app, mockSpan, mockLogger } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      knownHttpMethods: "PROPFIND" as any,
    });
    await injectUnknownMethod(app, "/api/unknown");
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.request.method",
      "_OTHER",
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.request.method_original",
      "PROPFIND",
    );
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.warn).toHaveBeenCalledTimes(1);
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("knownHttpMethods");
  });
});

// ---------------------------------------------------------------------------
// Semconv span naming
// ---------------------------------------------------------------------------

describe("semconv span naming", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("keeps the route template verbatim for matched routes", async () => {
    const { app, mockTracer, mockSpan } = buildApp({
      spanNameFormat: "semconv",
    });
    await app.inject({ method: "GET", url: "/api/files/123" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET /api/files/:id",
      undefined,
      { kind: SpanKind.SERVER, sanitizeSpanName: false },
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.route",
      "/api/files/:id",
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "url.path",
      "/api/files/123",
    );
  });

  test("uses HTTP as the span-name method for unknown methods on matched routes", async () => {
    const mockSpan = createMockSpan();
    const mockTracer = createMockTracer(mockSpan);
    const mockLogger = createMockLogger();
    const app = Fastify();
    // Fastify cannot register unknown methods, so simulate a matched route for
    // PROPFIND by shadowing routeOptions before the tracing hook runs.
    app.addHook("onRequest", async (req) => {
      if (req.method === "PROPFIND") {
        Object.defineProperty(req, "routeOptions", {
          value: { url: "/api/files/:id" },
          configurable: true,
        });
      }
    });
    app.get("/api/files/:id", async () => ({ ok: true }));
    StandardTracerFastifyRegisterHooks(
      app,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockTracer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockLogger as any,
      { spanNameFormat: "semconv" },
    );

    const res = await injectUnknownMethod(app, "/api/files/123");
    expect(res.statusCode).toBe(404);
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "HTTP /api/files/:id",
      undefined,
      { kind: SpanKind.SERVER, sanitizeSpanName: false },
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.request.method",
      "_OTHER",
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.request.method_original",
      "PROPFIND",
    );
  });

  test("never uses the URI path for unmatched routes", async () => {
    const { app, mockTracer, mockSpan } = buildApp({
      spanNameFormat: "semconv",
    });
    const res = await app.inject({ method: "GET", url: "/api/unknown/42" });
    expect(res.statusCode).toBe(404);
    expect(mockTracer.startSpan).toHaveBeenCalledWith("GET", undefined, {
      kind: SpanKind.SERVER,
      sanitizeSpanName: false,
    });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "url.path",
      "/api/unknown/42",
    );
    expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
      "http.route",
      expect.anything(),
    );
  });

  test("ignores unmatchedRouteSpanName in semconv format", async () => {
    const { app, mockTracer } = buildApp({
      spanNameFormat: "semconv",
      unmatchedRouteSpanName: "method",
    });
    await app.inject({ method: "GET", url: "/api/unknown/42" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith("GET", undefined, {
      kind: SpanKind.SERVER,
      sanitizeSpanName: false,
    });
  });

  test("uses HTTP for unmatched unknown methods", async () => {
    const { app, mockTracer } = buildApp({ spanNameFormat: "semconv" });
    await injectUnknownMethod(app, "/api/unknown");
    expect(mockTracer.startSpan).toHaveBeenCalledWith("HTTP", undefined, {
      kind: SpanKind.SERVER,
      sanitizeSpanName: false,
    });
  });

  test("keeps legacy names when spanNameFormat is explicitly legacy", async () => {
    const { app, mockTracer } = buildApp({ spanNameFormat: "legacy" });
    await app.inject({ method: "GET", url: "/api/files/123" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/files/_id",
      undefined,
      { kind: SpanKind.SERVER },
    );
  });

  test("strips control characters from semconv span names", async () => {
    const { app, mockTracer } = buildApp({ spanNameFormat: "semconv" });
    app.get("/api/weird\nroute", async () => ({ ok: true }));
    const res = await app.inject({ method: "GET", url: "/api/weird%0Aroute" });
    expect(res.statusCode).toBe(200);
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET /api/weirdroute",
      undefined,
      { kind: SpanKind.SERVER, sanitizeSpanName: false },
    );
  });
});

// ---------------------------------------------------------------------------
// Client abort and connection timeout (real sockets)
// ---------------------------------------------------------------------------

describe("span ending on abort and timeout", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("ends the span with ERROR on client abort", async () => {
    const { app, mockSpan } = buildApp();
    const port = await listen(app);
    try {
      await new Promise<void>((resolve) => {
        const req = http.get(
          { host: "127.0.0.1", port, path: "/api/hang" },
          () => resolve(),
        );
        req.on("error", () => resolve());
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 100);
      });
      await waitFor(() => {
        expect(mockSpan.end).toHaveBeenCalledTimes(1);
      });
      expect(mockSpan.setStatus).toHaveBeenCalledWith({
        code: SpanStatusCode.ERROR,
      });
      expect(mockSpan.setAttribute).toHaveBeenCalledWith(
        "error.type",
        "client_abort",
      );
    } finally {
      await app.close();
    }
  });

  test("ends the span with ERROR on connection timeout", async () => {
    const { app, mockSpan } = buildApp(undefined, { connectionTimeout: 150 });
    const port = await listen(app);
    try {
      const client = http.get({ host: "127.0.0.1", port, path: "/api/hang" });
      client.on("error", () => {});
      await waitFor(() => {
        expect(mockSpan.end).toHaveBeenCalledTimes(1);
      });
      expect(mockSpan.setStatus).toHaveBeenCalledWith({
        code: SpanStatusCode.ERROR,
      });
      expect(mockSpan.setAttribute).toHaveBeenCalledWith(
        "error.type",
        "timeout",
      );
      client.destroy();
    } finally {
      await app.close();
    }
  });

  test("keeps a specific error.type when a client abort arrives after onError", async () => {
    const meter = createMockMeter();
    const { app, mockSpan } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
    });
    app.setErrorHandler(() => new Promise(() => {}));
    const port = await listen(app);
    try {
      const client = http.get({
        host: "127.0.0.1",
        port,
        path: "/api/validation-error",
      });
      client.on("error", () => {});
      await waitFor(() => {
        expect(mockSpan.setAttribute).toHaveBeenCalledWith(
          "error.type",
          "FST_ERR_VALIDATION",
        );
      });
      client.destroy();
      await waitFor(() => {
        expect(mockSpan.end).toHaveBeenCalledTimes(1);
      });
      expect(mockSpan.setStatus).toHaveBeenCalledWith({
        code: SpanStatusCode.ERROR,
      });
      expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
        "error.type",
        "client_abort",
      );
      expect(meter.histogram.record).toHaveBeenCalledTimes(1);
      const [, attributes] = meter.histogram.record.mock.calls[0];
      expect(attributes["error.type"]).toBe("FST_ERR_VALIDATION");
    } finally {
      await app.close();
    }
  });

  test("keeps a specific error.type when a timeout arrives after onError", async () => {
    const meter = createMockMeter();
    const { app, mockSpan } = buildApp(
      {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        standardMeter: meter as any,
      },
      { connectionTimeout: 150 },
    );
    app.setErrorHandler(() => new Promise(() => {}));
    const port = await listen(app);
    try {
      const client = http.get({
        host: "127.0.0.1",
        port,
        path: "/api/validation-error",
      });
      client.on("error", () => {});
      await waitFor(() => {
        expect(mockSpan.setAttribute).toHaveBeenCalledWith(
          "error.type",
          "FST_ERR_VALIDATION",
        );
      });
      await waitFor(() => {
        expect(mockSpan.end).toHaveBeenCalledTimes(1);
      });
      expect(mockSpan.setStatus).toHaveBeenCalledWith({
        code: SpanStatusCode.ERROR,
      });
      expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
        "error.type",
        "timeout",
      );
      expect(meter.histogram.record).toHaveBeenCalledTimes(1);
      const [, attributes] = meter.histogram.record.mock.calls[0];
      expect(attributes["error.type"]).toBe("FST_ERR_VALIDATION");
      client.destroy();
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Registration guard
// ---------------------------------------------------------------------------

describe("registration guard", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("warns and ignores a second registration on the same instance", async () => {
    const { app, mockTracer, mockLogger } = buildApp();
    const secondLogger = createMockLogger();

    StandardTracerFastifyRegisterHooks(
      app,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockTracer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      secondLogger as any,
    );

    const secondModuleLogger =
      secondLogger.createModuleLogger.mock.results[0].value;
    expect(secondModuleLogger.warn).toHaveBeenCalledTimes(1);
    expect(
      mockLogger.createModuleLogger.mock.results[0].value.warn,
    ).not.toHaveBeenCalled();

    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/test",
      undefined,
      { kind: SpanKind.SERVER },
    );
  });

  test("ignores a second registration on an encapsulated child instance", async () => {
    const { app, mockSpan, mockTracer } = buildApp();
    const childSpan = createMockSpan();
    const childTracer = createMockTracer(childSpan);
    const childLogger = createMockLogger();

    app.register(async (child) => {
      StandardTracerFastifyRegisterHooks(
        child,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        childTracer as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        childLogger as any,
      );
      child.get("/api/child", async () => ({ ok: true }));
    });

    const res = await app.inject({ method: "GET", url: "/api/child" });
    expect(res.statusCode).toBe(200);
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    expect(childTracer.startSpan).not.toHaveBeenCalled();
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
    expect(childSpan.end).not.toHaveBeenCalled();
    const childModuleLogger =
      childLogger.createModuleLogger.mock.results[0].value;
    expect(childModuleLogger.warn).toHaveBeenCalledTimes(1);
  });

  test("instruments once when a child registration precedes the root one", async () => {
    const rootSpan = createMockSpan();
    const rootTracer = createMockTracer(rootSpan);
    const childSpan = createMockSpan();
    const childTracer = createMockTracer(childSpan);
    const mockLogger = createMockLogger();

    const app = Fastify();
    app.register(async (child) => {
      StandardTracerFastifyRegisterHooks(
        child,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        childTracer as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        mockLogger as any,
      );
      child.get("/api/child", async () => ({ ok: true }));
    });
    app.after(() => {
      StandardTracerFastifyRegisterHooks(
        app,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        rootTracer as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        mockLogger as any,
      );
    });

    const res = await app.inject({ method: "GET", url: "/api/child" });
    expect(res.statusCode).toBe(200);
    expect(childTracer.startSpan).toHaveBeenCalledTimes(1);
    expect(rootTracer.startSpan).not.toHaveBeenCalled();
    expect(childSpan.end).toHaveBeenCalledTimes(1);
    expect(rootSpan.end).not.toHaveBeenCalled();
  });

  test("registers independently on distinct root instances", async () => {
    const first = buildApp();
    const second = buildApp();

    await first.app.inject({ method: "GET", url: "/api/test" });
    await second.app.inject({ method: "GET", url: "/api/test" });

    expect(first.mockTracer.startSpan).toHaveBeenCalledTimes(1);
    expect(first.mockSpan.end).toHaveBeenCalledTimes(1);
    expect(second.mockTracer.startSpan).toHaveBeenCalledTimes(1);
    expect(second.mockSpan.end).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Fail-open hooks (A2)
// ---------------------------------------------------------------------------

describe("fail-open hooks", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("serves requests untraced and warns once when the tracer throws", async () => {
    const mockLogger = createMockLogger();
    const { app } = buildApp(undefined, undefined, {
      tracer: {
        startSpan: jest.fn(() => {
          throw "tracer exploded";
        }),
      },
      logger: mockLogger,
    });

    const res1 = await app.inject({ method: "GET", url: "/api/test" });
    const res2 = await app.inject({ method: "GET", url: "/api/test" });
    expect(res1.statusCode).toBe(200);
    expect(res2.statusCode).toBe(200);

    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.warn).toHaveBeenCalledTimes(1);
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("tracer exploded");
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("onRequest");
  });

  test("serves requests untraced when span operations throw", async () => {
    const throwingSpan = {
      setAttribute: jest.fn(() => {
        throw new Error("span exploded");
      }),
      setStatus: jest.fn(() => {
        throw new Error("span exploded");
      }),
      end: jest.fn(() => {
        throw new Error("span exploded");
      }),
      recordException: jest.fn(() => {
        throw new Error("span exploded");
      }),
    };
    const { app, mockLogger } = buildApp(undefined, undefined, {
      tracer: { startSpan: jest.fn().mockReturnValue(throwingSpan) },
    });

    const res = await app.inject({ method: "GET", url: "/api/test" });
    expect(res.statusCode).toBe(200);
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.warn).toHaveBeenCalledTimes(1);
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("span exploded");
  });

  test("serves requests when the logger itself throws", async () => {
    const throwingLogger = {
      createModuleLogger: jest.fn().mockReturnValue({
        info: jest.fn(),
        warn: jest.fn(() => {
          throw new Error("logger exploded");
        }),
        error: jest.fn(),
      }),
    };
    const { app } = buildApp(undefined, undefined, {
      tracer: {
        startSpan: jest.fn(() => {
          throw new Error("tracer exploded");
        }),
      },
      logger: throwingLogger,
    });

    const res = await app.inject({ method: "GET", url: "/api/test" });
    expect(res.statusCode).toBe(200);
    const moduleLogger =
      throwingLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.warn).toHaveBeenCalledTimes(1);
  });

  test("ends the created span when onRequest setup throws after span creation", async () => {
    const span = createMockSpan();
    span.setAttribute.mockImplementation(() => {
      throw new Error("attribute exploded");
    });
    const { app, mockLogger } = buildApp(undefined, undefined, {
      tracer: { startSpan: jest.fn().mockReturnValue(span) },
    });

    const res = await app.inject({ method: "GET", url: "/api/test" });
    expect(res.statusCode).toBe(200);
    expect(span.end).toHaveBeenCalledTimes(1);
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.warn).toHaveBeenCalledTimes(1);
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("attribute exploded");
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("onRequest");
  });

  test("keeps the request when span.end also throws in the onRequest catch", async () => {
    const span = createMockSpan();
    span.setAttribute.mockImplementation(() => {
      throw new Error("attribute exploded");
    });
    span.end.mockImplementation(() => {
      throw new Error("end exploded");
    });
    const { app, mockLogger } = buildApp(undefined, undefined, {
      tracer: { startSpan: jest.fn().mockReturnValue(span) },
    });

    const res = await app.inject({ method: "GET", url: "/api/test" });
    expect(res.statusCode).toBe(200);
    expect(span.end).toHaveBeenCalledTimes(1);
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.warn).toHaveBeenCalledTimes(1);
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("attribute exploded");
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("onRequest");
  });

  test("ends the deferred slow-list span when request attribute setup throws", async () => {
    const span = createMockSpan();
    span.setAttribute.mockImplementation(() => {
      throw new Error("attribute exploded");
    });
    const startSpan = jest.fn().mockReturnValue(span);
    const { app, mockLogger } = buildApp(
      { slowList: ["GET-/api/test"], slowThresholdMs: 0 },
      undefined,
      { tracer: { startSpan } },
    );

    const res = await app.inject({ method: "GET", url: "/api/test" });
    expect(res.statusCode).toBe(200);
    expect(startSpan).toHaveBeenCalledTimes(1);
    expect(span.end).toHaveBeenCalledTimes(1);
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.warn).toHaveBeenCalledTimes(1);
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("attribute exploded");
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("onResponse");
  });

  test("keeps the request when span.end also throws in the deferred cleanup", async () => {
    const span = createMockSpan();
    span.setAttribute.mockImplementation(() => {
      throw new Error("attribute exploded");
    });
    span.end.mockImplementation(() => {
      throw new Error("end exploded");
    });
    const { app, mockLogger } = buildApp(
      { slowList: ["GET-/api/test"], slowThresholdMs: 0 },
      undefined,
      { tracer: { startSpan: jest.fn().mockReturnValue(span) } },
    );

    const res = await app.inject({ method: "GET", url: "/api/test" });
    expect(res.statusCode).toBe(200);
    expect(span.end).toHaveBeenCalledTimes(1);
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.warn).toHaveBeenCalledTimes(1);
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("attribute exploded");
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("onResponse");
  });

  test("keeps the response when span.end throws on response", async () => {
    const span = createMockSpan();
    span.end.mockImplementation(() => {
      throw new Error("end exploded");
    });
    const { app, mockLogger } = buildApp(undefined, undefined, {
      tracer: { startSpan: jest.fn().mockReturnValue(span) },
    });

    const res = await app.inject({ method: "GET", url: "/api/test" });
    expect(res.statusCode).toBe(200);
    expect(span.end).toHaveBeenCalledTimes(1);
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.warn).toHaveBeenCalledTimes(1);
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("end exploded");
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("onResponse");
  });

  test("keeps the response when span.setStatus throws in onError", async () => {
    const span = createMockSpan();
    span.setStatus.mockImplementation(() => {
      throw new Error("status exploded");
    });
    const { app, mockLogger } = buildApp(undefined, undefined, {
      tracer: { startSpan: jest.fn().mockReturnValue(span) },
    });

    const res = await app.inject({ method: "GET", url: "/api/error-test" });
    expect(res.statusCode).toBe(500);
    expect(span.end).toHaveBeenCalledTimes(1);
    expect(span.setAttribute).toHaveBeenCalledWith(
      "http.response.status_code",
      500,
    );
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.warn).toHaveBeenCalledTimes(1);
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("status exploded");
    expect(moduleLogger.warn.mock.calls[0][0]).toContain("onError");
  });

  test("warns and ends the span when the abort hook fails", async () => {
    const span = createMockSpan();
    span.setStatus.mockImplementation(() => {
      throw new Error("abort exploded");
    });
    const { app, mockLogger } = buildApp(undefined, undefined, {
      tracer: { startSpan: jest.fn().mockReturnValue(span) },
    });
    const port = await listen(app);
    try {
      await new Promise<void>((resolve) => {
        const req = http.get(
          { host: "127.0.0.1", port, path: "/api/hang" },
          () => resolve(),
        );
        req.on("error", () => resolve());
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 100);
      });
      await waitFor(() => {
        expect(span.end).toHaveBeenCalledTimes(1);
      });
      const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
      expect(moduleLogger.warn).toHaveBeenCalledTimes(1);
      expect(moduleLogger.warn.mock.calls[0][0]).toContain("abort exploded");
    } finally {
      await app.close();
    }
  });

  test("warns and ends the span when the timeout hook fails", async () => {
    const span = createMockSpan();
    span.setStatus.mockImplementation(() => {
      throw new Error("timeout exploded");
    });
    const { app, mockLogger } = buildApp(
      undefined,
      { connectionTimeout: 150 },
      { tracer: { startSpan: jest.fn().mockReturnValue(span) } },
    );
    const port = await listen(app);
    try {
      const client = http.get({ host: "127.0.0.1", port, path: "/api/hang" });
      client.on("error", () => {});
      await waitFor(() => {
        expect(span.end).toHaveBeenCalledTimes(1);
      });
      const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
      expect(moduleLogger.warn).toHaveBeenCalledTimes(1);
      expect(moduleLogger.warn.mock.calls[0][0]).toContain("timeout exploded");
      client.destroy();
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// unmatchedRouteSpanName option (B1)
// ---------------------------------------------------------------------------

describe("unmatchedRouteSpanName option", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("uses the method as span name for unmatched routes when set to method", async () => {
    const { app, mockTracer, mockSpan } = buildApp({
      unmatchedRouteSpanName: "method",
    });
    const res = await app.inject({ method: "GET", url: "/api/unknown/42" });
    expect(res.statusCode).toBe(404);
    expect(mockTracer.startSpan).toHaveBeenCalledWith("GET", undefined, {
      kind: SpanKind.SERVER,
    });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "url.path",
      "/api/unknown/42",
    );
    expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
      "http.route",
      expect.anything(),
    );
  });

  test("uses the request method for unmatched non-GET requests", async () => {
    const { app, mockTracer } = buildApp({
      unmatchedRouteSpanName: "method",
    });
    await app.inject({ method: "POST", url: "/api/unknown" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith("POST", undefined, {
      kind: SpanKind.SERVER,
    });
  });

  test("keeps the route template for matched routes with method policy", async () => {
    const { app, mockTracer } = buildApp({
      unmatchedRouteSpanName: "method",
    });
    await app.inject({ method: "GET", url: "/api/files/123" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/files/_id",
      undefined,
      { kind: SpanKind.SERVER },
    );
  });

  test("keeps the path fallback by default", async () => {
    const { app, mockTracer } = buildApp();
    await app.inject({ method: "GET", url: "/api/unknown/42" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/unknown/42",
      undefined,
      { kind: SpanKind.SERVER },
    );
  });
});

// ---------------------------------------------------------------------------
// Option validation at registration
// ---------------------------------------------------------------------------

describe("option validation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("prepends a missing leading slash to rootApiPath and warns", async () => {
    const { app, mockTracer, mockLogger } = buildApp({ rootApiPath: "api" });
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    const warnings = warningsOf(mockLogger);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("rootApiPath");
    expect(warnings[0]).toContain('normalized to "/api"');
  });

  test("treats rootApiPath: '' as / and traces every path", async () => {
    const { app, mockTracer, mockLogger } = buildApp({ rootApiPath: "" });
    app.get("/outside", async () => ({ ok: true }));
    await app.inject({ method: "GET", url: "/outside" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/outside",
      undefined,
      { kind: SpanKind.SERVER },
    );
    const warnings = warningsOf(mockLogger);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('normalized to "/"');
  });

  test("trims whitespace and trailing slashes from rootApiPath and warns", async () => {
    const { app, mockTracer, mockLogger } = buildApp({ rootApiPath: " api/ " });
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    expect(warningsOf(mockLogger)).toHaveLength(1);
    expect(warningsOf(mockLogger)[0]).toContain('normalized to "/api"');
  });

  test("does not warn for already normalized rootApiPath values", async () => {
    for (const rootApiPath of ["/api", "/"]) {
      const { app, mockLogger } = buildApp({ rootApiPath });
      expect(warningsOf(mockLogger)).toEqual([]);
      await app.close();
    }
  });

  test("warns and falls back to /api for a non-string rootApiPath", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rootApiPath: 42 as any,
    });
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    const warnings = warningsOf(mockLogger);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("rootApiPath");
    expect(warnings[0]).toContain("/api");
  });

  test("accepts the explicit unmatchedRouteSpanName values without warning", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      unmatchedRouteSpanName: "method",
    });
    await app.inject({ method: "GET", url: "/api/unknown/42" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith("GET", undefined, {
      kind: SpanKind.SERVER,
    });
    expect(warningsOf(mockLogger)).toEqual([]);
  });

  test("warns and falls back to path naming for an invalid unmatchedRouteSpanName", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      unmatchedRouteSpanName: "uri" as any,
    });
    await app.inject({ method: "GET", url: "/api/unknown/42" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/unknown/42",
      undefined,
      { kind: SpanKind.SERVER },
    );
    const warnings = warningsOf(mockLogger);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("unmatchedRouteSpanName");
  });

  test("warns and falls back to legacy naming for an invalid spanNameFormat", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      spanNameFormat: "otel" as any,
    });
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/test",
      undefined,
      { kind: SpanKind.SERVER },
    );
    const warnings = warningsOf(mockLogger);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("spanNameFormat");
  });

  test("warns and ignores a non-array ignoreList", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ignoreList: "GET-/api/test" as any,
    });
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    const warnings = warningsOf(mockLogger);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ignoreList");
  });

  test("warns and ignores invalid ignoreList entries", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ignoreList: ["GET-/api/test", 42, ""] as any,
    });
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
    await app.inject({ method: "GET", url: "/api/status" });
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    const warnings = warningsOf(mockLogger);
    expect(warnings).toHaveLength(2);
    expect(warnings.every((warning) => warning.includes("ignoreList"))).toBe(
      true,
    );
  });

  test("auto-sanitizes and trims legacy ignoreList entries", async () => {
    const { app, mockTracer } = buildApp({
      ignoreList: [" GET-/api/files/:id "],
    });
    await app.inject({ method: "GET", url: "/api/files/123" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("auto-sanitizes ignoreListPrefix entries", async () => {
    const { app, mockTracer } = buildApp({
      ignoreListPrefix: ["GET-/api/files/"],
    });
    await app.inject({ method: "GET", url: "/api/files/123" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("auto-sanitizes ignoreListSuffix entries", async () => {
    const { app, mockTracer } = buildApp({
      ignoreListSuffix: [" :id "],
    });
    await app.inject({ method: "GET", url: "/api/files/123" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("matches semconv ignoreList entries verbatim", async () => {
    const { app, mockTracer } = buildApp({
      spanNameFormat: "semconv",
      ignoreList: ["GET /api/files/:id"],
    });
    await app.inject({ method: "GET", url: "/api/files/123" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("legacy ignore entries do not match semconv span names", async () => {
    const { app, mockTracer } = buildApp({
      spanNameFormat: "semconv",
      ignoreList: ["GET-/api/files/_id"],
    });
    await app.inject({ method: "GET", url: "/api/files/123" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET /api/files/:id",
      undefined,
      { kind: SpanKind.SERVER, sanitizeSpanName: false },
    );
  });

  test("warns and ignores semconv ignoreList entries empty after normalization", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      spanNameFormat: "semconv",
      ignoreList: ["\u0000"],
    });
    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    const warnings = warningsOf(mockLogger);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ignoreList");
    expect(warnings[0]).toContain("empty after normalization");
  });
});

// ---------------------------------------------------------------------------
// standardMeter option (B2)
// ---------------------------------------------------------------------------

describe("standardMeter option", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("records the request duration histogram with method, route and status", async () => {
    const meter = createMockMeter();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { app } = buildApp({ standardMeter: meter as any });

    await app.inject({ method: "GET", url: "/api/test" });

    expect(meter.createHistogram).toHaveBeenCalledWith(
      "http.server.request.duration",
      {
        unit: "s",
        description: "Duration of HTTP server requests.",
        advice: {
          explicitBucketBoundaries: [
            0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5,
            7.5, 10,
          ],
        },
        unprefixed: false,
      },
    );
    expect(meter.histogram.record).toHaveBeenCalledTimes(1);
    const [value, attributes] = meter.histogram.record.mock.calls[0];
    expect(typeof value).toBe("number");
    expect(value).toBeGreaterThanOrEqual(0);
    expect(attributes).toEqual({
      "http.request.method": "GET",
      "url.scheme": "http",
      "network.protocol.version": "1.1",
      "http.route": "/api/test",
      "http.response.status_code": 200,
    });
  });

  test("omits http.route for unmatched routes", async () => {
    const meter = createMockMeter();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { app } = buildApp({ standardMeter: meter as any });

    await app.inject({ method: "GET", url: "/api/unknown/42" });

    expect(meter.histogram.record).toHaveBeenCalledTimes(1);
    const [, attributes] = meter.histogram.record.mock.calls[0];
    expect(attributes).toEqual({
      "http.request.method": "GET",
      "url.scheme": "http",
      "network.protocol.version": "1.1",
      "http.response.status_code": 404,
    });
  });

  test("records error.type on a returned 5xx response", async () => {
    const meter = createMockMeter();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { app } = buildApp({ standardMeter: meter as any });

    await app.inject({ method: "GET", url: "/api/server-error" });

    expect(meter.histogram.record).toHaveBeenCalledTimes(1);
    const [, attributes] = meter.histogram.record.mock.calls[0];
    expect(attributes).toEqual({
      "http.request.method": "GET",
      "url.scheme": "http",
      "network.protocol.version": "1.1",
      "http.route": "/api/server-error",
      "http.response.status_code": 500,
      "error.type": "500",
    });
  });

  test("keeps the specific error.type on a thrown 5xx response", async () => {
    const meter = createMockMeter();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { app } = buildApp({ standardMeter: meter as any });

    await app.inject({ method: "GET", url: "/api/error-test" });

    expect(meter.histogram.record).toHaveBeenCalledTimes(1);
    const [, attributes] = meter.histogram.record.mock.calls[0];
    expect(attributes).toEqual({
      "http.request.method": "GET",
      "url.scheme": "http",
      "network.protocol.version": "1.1",
      "http.route": "/api/error-test",
      "http.response.status_code": 500,
      "error.type": "Error",
    });
  });

  test("records the metric error.type for a thrown 403", async () => {
    const meter = createMockMeter();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { app } = buildApp({ standardMeter: meter as any });

    await app.inject({ method: "GET", url: "/api/forbidden" });

    expect(meter.histogram.record).toHaveBeenCalledTimes(1);
    const [, attributes] = meter.histogram.record.mock.calls[0];
    expect(attributes).toEqual({
      "http.request.method": "GET",
      "url.scheme": "http",
      "network.protocol.version": "1.1",
      "http.route": "/api/forbidden",
      "http.response.status_code": 403,
      "error.type": "Error",
    });
  });

  test("records the metric error.type for a thrown FST_ERR_VALIDATION 400", async () => {
    const meter = createMockMeter();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { app } = buildApp({ standardMeter: meter as any });

    await app.inject({ method: "GET", url: "/api/validation-error" });

    expect(meter.histogram.record).toHaveBeenCalledTimes(1);
    const [, attributes] = meter.histogram.record.mock.calls[0];
    expect(attributes).toEqual({
      "http.request.method": "GET",
      "url.scheme": "http",
      "network.protocol.version": "1.1",
      "http.route": "/api/validation-error",
      "http.response.status_code": 400,
      "error.type": "FST_ERR_VALIDATION",
    });
  });

  test("records the metric error.type when a custom error handler answers 2xx", async () => {
    const meter = createMockMeter();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { app } = buildApp({ standardMeter: meter as any });
    app.setErrorHandler((_error, _req, reply) => {
      reply.status(200).send({ swallowed: true });
    });

    await app.inject({ method: "GET", url: "/api/error-test" });

    expect(meter.histogram.record).toHaveBeenCalledTimes(1);
    const [, attributes] = meter.histogram.record.mock.calls[0];
    expect(attributes).toEqual({
      "http.request.method": "GET",
      "url.scheme": "http",
      "network.protocol.version": "1.1",
      "http.route": "/api/error-test",
      "http.response.status_code": 200,
      "error.type": "Error",
    });
  });

  test("does not record error.type on a returned 4xx response", async () => {
    const meter = createMockMeter();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { app } = buildApp({ standardMeter: meter as any });

    await app.inject({ method: "GET", url: "/api/status" });

    expect(meter.histogram.record).toHaveBeenCalledTimes(1);
    const [, attributes] = meter.histogram.record.mock.calls[0];
    expect(attributes).toEqual({
      "http.request.method": "GET",
      "url.scheme": "http",
      "network.protocol.version": "1.1",
      "http.route": "/api/status",
      "http.response.status_code": 400,
    });
  });

  test("normalizes an unknown method to _OTHER without method_original", async () => {
    const meter = createMockMeter();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { app } = buildApp({ standardMeter: meter as any });

    await injectUnknownMethod(app, "/api/unknown/42");

    expect(meter.histogram.record).toHaveBeenCalledTimes(1);
    const [, attributes] = meter.histogram.record.mock.calls[0];
    expect(attributes).toEqual({
      "http.request.method": "_OTHER",
      "url.scheme": "http",
      "network.protocol.version": "1.1",
      "http.response.status_code": 404,
    });
  });

  test("records QUERY and extended known methods in the histogram", async () => {
    const meter = createMockMeter();
    const { app } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
      knownHttpMethods: ["PROPFIND"],
    });
    app.route({
      method: "QUERY",
      url: "/api/query",
      handler: async () => ({ ok: true }),
    });

    await app.inject({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      method: "QUERY" as any,
      url: "/api/query",
      payload: "{}",
      headers: { "content-type": "application/json" },
    });
    await injectUnknownMethod(app, "/api/unknown");

    expect(meter.histogram.record).toHaveBeenCalledTimes(2);
    const methods = meter.histogram.record.mock.calls.map(
      (call: unknown[]) =>
        (call[1] as Record<string, unknown>)["http.request.method"],
    );
    expect(methods).toEqual(["QUERY", "PROPFIND"]);
  });

  test("does not record for ignored requests", async () => {
    const meter = createMockMeter();
    const { app } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
      ignoreList: ["GET-/api/test"],
    });

    await app.inject({ method: "GET", url: "/api/test" });

    expect(meter.histogram.record).not.toHaveBeenCalled();
  });

  test("records error.type instead of a status code on client abort", async () => {
    const meter = createMockMeter();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { app } = buildApp({ standardMeter: meter as any });
    const port = await listen(app);
    try {
      await new Promise<void>((resolve) => {
        const req = http.get(
          { host: "127.0.0.1", port, path: "/api/hang" },
          () => resolve(),
        );
        req.on("error", () => resolve());
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 100);
      });
      await waitFor(() => {
        expect(meter.histogram.record).toHaveBeenCalledTimes(1);
      });
      const [, attributes] = meter.histogram.record.mock.calls[0];
      expect(attributes).toEqual({
        "http.request.method": "GET",
        "url.scheme": "http",
        "network.protocol.version": "1.1",
        "http.route": "/api/hang",
        "error.type": "client_abort",
      });
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Histogram options
// ---------------------------------------------------------------------------

describe("histogram options", () => {
  const SEMCONV_BOUNDARIES = [
    0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
  ];

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("uses the semconv unit, description and boundaries by default", async () => {
    const meter = createMockMeter();
    const { app } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
    });

    expect(meter.createHistogram).toHaveBeenCalledTimes(1);
    expect(meter.createHistogram).toHaveBeenCalledWith(
      "http.server.request.duration",
      {
        unit: "s",
        description: "Duration of HTTP server requests.",
        advice: { explicitBucketBoundaries: SEMCONV_BOUNDARIES },
        unprefixed: false,
      },
    );
    await app.close();
  });

  test("unprefixedMetricName: true forwards unprefixed: true", async () => {
    const meter = createMockMeter();
    const { app } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
      unprefixedMetricName: true,
    });

    expect(meter.createHistogram).toHaveBeenCalledWith(
      "http.server.request.duration",
      expect.objectContaining({ unprefixed: true }),
    );
    await app.close();
  });

  test("unprefixedMetricName: false keeps the prefixed default", async () => {
    const meter = createMockMeter();
    const { app } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
      unprefixedMetricName: false,
    });

    expect(meter.createHistogram).toHaveBeenCalledWith(
      "http.server.request.duration",
      expect.objectContaining({ unprefixed: false }),
    );
    await app.close();
  });

  test("forwards custom boundaries verbatim in a fresh array", async () => {
    const meter = createMockMeter();
    const customBoundaries = [0.001, 0.01, 0.1, 1, 10];
    const { app } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
      histogramOptions: { explicitBucketBoundaries: customBoundaries },
    });

    const [, histogramOptions] = meter.createHistogram.mock.calls[0];
    expect(histogramOptions.advice.explicitBucketBoundaries).toEqual(
      customBoundaries,
    );
    expect(histogramOptions.advice.explicitBucketBoundaries).not.toBe(
      customBoundaries,
    );
    expect(histogramOptions.unit).toBe("s");
    expect(histogramOptions.description).toBe(
      "Duration of HTTP server requests.",
    );
    await app.close();
  });

  test("warns and falls back to the default boundaries for malformed boundaries", async () => {
    const invalidValues: unknown[] = [
      5,
      "5",
      {},
      [],
      [0.1, "1"],
      [NaN],
      [Infinity],
      [1, 0.1],
      [0.1, 0.1],
    ];
    for (const explicitBucketBoundaries of invalidValues) {
      jest.clearAllMocks();
      const meter = createMockMeter();
      const { app, mockLogger } = buildApp({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        standardMeter: meter as any,
        histogramOptions: {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          explicitBucketBoundaries: explicitBucketBoundaries as any,
        },
      });

      expect(meter.createHistogram).toHaveBeenCalledWith(
        "http.server.request.duration",
        expect.objectContaining({
          advice: { explicitBucketBoundaries: SEMCONV_BOUNDARIES },
        }),
      );
      const warnings = warningsOf(mockLogger);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("explicitBucketBoundaries");
      expect(warnings[0]).toContain("default boundaries");
      await app.close();
    }
  });

  test("warns and falls back to the defaults for a non-object histogramOptions", async () => {
    for (const histogramOptions of [5, null, [], "custom"]) {
      jest.clearAllMocks();
      const meter = createMockMeter();
      const { app, mockLogger } = buildApp({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        standardMeter: meter as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        histogramOptions: histogramOptions as any,
      });

      expect(meter.createHistogram).toHaveBeenCalledWith(
        "http.server.request.duration",
        {
          unit: "s",
          description: "Duration of HTTP server requests.",
          advice: { explicitBucketBoundaries: SEMCONV_BOUNDARIES },
          unprefixed: false,
        },
      );
      const warnings = warningsOf(mockLogger);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("histogramOptions");
      await app.close();
    }
  });

  test("forwards a custom unit and description", async () => {
    const meter = createMockMeter();
    const { app } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
      histogramOptions: { unit: "ms", description: "custom description" },
    });

    expect(meter.createHistogram).toHaveBeenCalledWith(
      "http.server.request.duration",
      {
        unit: "ms",
        description: "custom description",
        advice: { explicitBucketBoundaries: SEMCONV_BOUNDARIES },
        unprefixed: false,
      },
    );
    await app.close();
  });

  test("creates the histogram once per registration, not per request", async () => {
    const meter = createMockMeter();
    const { app } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
    });

    await app.inject({ method: "GET", url: "/api/test" });
    await app.inject({ method: "GET", url: "/api/test" });

    expect(meter.createHistogram).toHaveBeenCalledTimes(1);
    expect(meter.histogram.record).toHaveBeenCalledTimes(2);
    await app.close();
  });

  test("custom boundaries do not change span behaviour", async () => {
    const meter = createMockMeter();
    const { app, mockSpan } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
      histogramOptions: { explicitBucketBoundaries: [0.001, 0.01, 0.1, 1, 10] },
    });

    await app.inject({ method: "GET", url: "/api/test" });

    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.response.status_code",
      200,
    );
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
    expect(meter.histogram.record).toHaveBeenCalledTimes(1);
    await app.close();
  });

  test("histogramOptions without standardMeter is a no-op", async () => {
    const { app } = buildApp({
      histogramOptions: { explicitBucketBoundaries: [0.001, 1] },
      unprefixedMetricName: true,
    });

    const res = await app.inject({ method: "GET", url: "/api/test" });

    expect(res.statusCode).toBe(200);
    await app.close();
  });
});

// ---------------------------------------------------------------------------
// OTelRequestSpan / OTelRequestContext / req.tracerSpanApi
// ---------------------------------------------------------------------------

describe("OTelRequestSpan", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("returns a span for traced requests", async () => {
    const { app } = buildApp();
    const res = await app.inject({ method: "GET", url: "/api/echo" });
    expect(JSON.parse(res.body)).toEqual({ hasSpan: true });
  });

  test("returns undefined for OPTIONS requests", async () => {
    const { app } = buildApp();
    const res = await app.inject({ method: "OPTIONS", url: "/api/echo" });
    expect(JSON.parse(res.body)).toEqual({ hasSpan: false });
  });

  test("returns undefined for requests outside rootApiPath", async () => {
    const { app } = buildApp({ rootApiPath: "/api/v2" });
    const res = await app.inject({ method: "GET", url: "/api/echo" });
    expect(JSON.parse(res.body)).toEqual({ hasSpan: false });
  });

  test("returns undefined for requests matching ignoreList", async () => {
    const { app } = buildApp({ ignoreList: ["GET-/api/echo"] });
    const res = await app.inject({ method: "GET", url: "/api/echo" });
    expect(JSON.parse(res.body)).toEqual({ hasSpan: false });
  });

  test("returns undefined for requests matching ignoreListPrefix", async () => {
    const { app } = buildApp({ ignoreListPrefix: ["GET-/api/ech"] });
    const res = await app.inject({ method: "GET", url: "/api/echo" });
    expect(JSON.parse(res.body)).toEqual({ hasSpan: false });
  });

  test("returns undefined for requests matching ignoreListSuffix", async () => {
    const { app } = buildApp({ ignoreListSuffix: ["/echo"] });
    const res = await app.inject({ method: "GET", url: "/api/echo" });
    expect(JSON.parse(res.body)).toEqual({ hasSpan: false });
  });
});

describe("OTelRequestContext and req.tracerSpanApi", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("exposes the context and the deprecated alias for traced requests", async () => {
    const { app } = buildApp();
    const res = await app.inject({ method: "GET", url: "/api/context" });
    expect(JSON.parse(res.body)).toEqual({
      hasSpan: true,
      hasAlias: true,
      aliasEqualsSpan: true,
      hasContext: true,
    });
  });

  test("returns undefined for untraced requests", async () => {
    const { app } = buildApp({ ignoreList: ["GET-/api/context"] });
    const res = await app.inject({ method: "GET", url: "/api/context" });
    expect(JSON.parse(res.body)).toEqual({
      hasSpan: false,
      hasAlias: false,
      aliasEqualsSpan: false,
      hasContext: false,
    });
  });
});

// ---------------------------------------------------------------------------
// Per-request state cleanup
// ---------------------------------------------------------------------------

describe("per-request state cleanup", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function captureAfterResponse(app: FastifyInstance) {
    const captured: {
      span?: unknown;
      context?: unknown;
      alias?: unknown;
    } = {};
    app.addHook("onResponse", async (req) => {
      captured.span = OTelRequestSpan(req);
      captured.context = OTelRequestContext(req);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      captured.alias = (req as any).tracerSpanApi;
    });
    return captured;
  }

  test("clears the span, context and deprecated alias after onResponse", async () => {
    const { app, mockSpan } = buildApp();
    const captured = captureAfterResponse(app);

    const res = await app.inject({ method: "GET", url: "/api/test" });

    expect(res.statusCode).toBe(200);
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
    expect(captured.span).toBeUndefined();
    expect(captured.context).toBeUndefined();
    expect(captured.alias).toBeUndefined();
  });

  test("clears the state after onError and onResponse", async () => {
    const { app, mockSpan } = buildApp();
    const captured = captureAfterResponse(app);

    const res = await app.inject({ method: "GET", url: "/api/error-test" });

    expect(res.statusCode).toBe(500);
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
    expect(mockSpan.recordException).toHaveBeenCalledTimes(1);
    expect(captured.span).toBeUndefined();
    expect(captured.context).toBeUndefined();
    expect(captured.alias).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Slow-list deferred tracing
// ---------------------------------------------------------------------------

describe("slowList option", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("creates no span and records the histogram for a fast slow-list request", async () => {
    const meter = createMockMeter();
    const { app, mockTracer } = buildApp({
      slowList: ["GET-/api/test"],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
    });

    const res = await app.inject({ method: "GET", url: "/api/test" });

    expect(res.statusCode).toBe(200);
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
    expect(meter.histogram.record).toHaveBeenCalledTimes(1);
    const [value, attributes] = meter.histogram.record.mock.calls[0];
    expect(value).toBeGreaterThanOrEqual(0);
    expect(attributes).toEqual({
      "http.request.method": "GET",
      "url.scheme": "http",
      "network.protocol.version": "1.1",
      "http.route": "/api/test",
      "http.response.status_code": 200,
    });
  });

  test("keeps OTelRequestSpan, OTelRequestContext and the alias undefined in handlers", async () => {
    const { app, mockTracer } = buildApp({
      slowList: ["GET-/api/context", "GET-/api/echo"],
    });

    const contextRes = await app.inject({ method: "GET", url: "/api/context" });
    expect(JSON.parse(contextRes.body)).toEqual({
      hasSpan: false,
      hasAlias: false,
      aliasEqualsSpan: false,
      hasContext: false,
    });
    const echoRes = await app.inject({ method: "GET", url: "/api/echo" });
    expect(JSON.parse(echoRes.body)).toEqual({ hasSpan: false });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("still traces requests that do not match the slow list eagerly", async () => {
    const { app, mockTracer } = buildApp({
      slowList: ["GET-/api/test"],
    });

    await app.inject({ method: "GET", url: "/api/status" });

    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET-/api/status",
      undefined,
      { kind: SpanKind.SERVER },
    );
  });

  test("matches slowListPrefix entries", async () => {
    const { app, mockTracer } = buildApp({
      slowListPrefix: ["GET-/api/f"],
    });

    await app.inject({ method: "GET", url: "/api/files/123" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();

    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
  });

  test("matches slowListSuffix entries", async () => {
    const { app, mockTracer } = buildApp({
      slowListSuffix: ["/test"],
    });

    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();

    await app.inject({ method: "GET", url: "/api/pub/health" });
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
  });

  test("normalizes slow-list entries for the legacy format", async () => {
    const { app, mockTracer } = buildApp({
      slowList: ["  GET-/api/files/:id  "],
    });

    await app.inject({ method: "GET", url: "/api/files/123" });

    expect(mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("normalizes slow-list entries for the semconv format", async () => {
    const { app, mockTracer } = buildApp({
      spanNameFormat: "semconv",
      slowList: ["GET /api/files/:id"],
    });

    await app.inject({ method: "GET", url: "/api/files/123" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();

    // Sanitization keeps semconv names verbatim (control chars stripped).
    await app.inject({ method: "GET", url: "/api/error-test" });
    expect(mockTracer.startSpan).toHaveBeenCalledWith(
      "GET /api/error-test",
      undefined,
      { kind: SpanKind.SERVER, sanitizeSpanName: false },
    );
  });

  test("ignore lists take precedence over the slow list", async () => {
    const meter = createMockMeter();
    const { app, mockTracer } = buildApp({
      slowList: ["GET-/api/test"],
      ignoreList: ["GET-/api/test"],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
    });

    await app.inject({ method: "GET", url: "/api/test" });

    expect(mockTracer.startSpan).not.toHaveBeenCalled();
    expect(meter.histogram.record).not.toHaveBeenCalled();
  });

  test("ignore prefixes take precedence over the slow list even on errors", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      slowList: ["GET-/api/error-test"],
      ignoreListPrefix: ["GET-/api/error"],
    });

    const res = await app.inject({ method: "GET", url: "/api/error-test" });

    expect(res.statusCode).toBe(500);
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.error).not.toHaveBeenCalled();
  });

  test("materializes a backdated SERVER span when the request is slow", async () => {
    const meter = createMockMeter();
    const before = Date.now();
    const { app, mockTracer, mockSpan } = buildApp({
      slowList: ["GET-/api/test"],
      slowThresholdMs: 0,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
    });

    const res = await app.inject({ method: "GET", url: "/api/test" });

    expect(res.statusCode).toBe(200);
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    const [name, parent, options] = mockTracer.startSpan.mock.calls[0];
    expect(name).toBe("GET-/api/test");
    expect(parent).toBeUndefined();
    expect(options.kind).toBe(SpanKind.SERVER);
    expect(options.startTime).toBeInstanceOf(Date);
    expect(options.startTime.getTime()).toBeGreaterThanOrEqual(before - 5);
    expect(options.startTime.getTime()).toBeLessThanOrEqual(Date.now());
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.request.method",
      "GET",
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("url.path", "/api/test");
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("url.scheme", "http");
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "network.protocol.version",
      "1.1",
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.route",
      "/api/test",
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.response.status_code",
      200,
    );
    expect(mockSpan.setStatus).not.toHaveBeenCalled();
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
    expect(meter.histogram.record).toHaveBeenCalledTimes(1);
  });

  test("materializes a slow-list span with every standard attribute", async () => {
    const { app, mockTracer, mockSpan } = buildApp(
      {
        slowList: ["GET-/api/files/_id"],
        slowThresholdMs: 0,
      },
      { trustProxy: true },
    );

    await app.inject({ method: "GET", url: "/api/files/123?x=1" });

    const [, , options] = mockTracer.startSpan.mock.calls[0];
    expect(options.startTime).toBeInstanceOf(Date);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.request.method",
      "GET",
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "url.path",
      "/api/files/123",
    );
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.route",
      "/api/files/:id",
    );
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  test("materializes an ERROR span on a returned 5xx response by default threshold", async () => {
    const { app, mockTracer, mockSpan } = buildApp({
      slowList: ["GET-/api/server-error"],
    });

    const res = await app.inject({ method: "GET", url: "/api/server-error" });

    expect(res.statusCode).toBe(500);
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    const [name, , options] = mockTracer.startSpan.mock.calls[0];
    expect(name).toBe("GET-/api/server-error");
    expect(options.kind).toBe(SpanKind.SERVER);
    expect(options.startTime).toBeInstanceOf(Date);
    expect(mockSpan.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
    });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("error.type", "500");
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.response.status_code",
      500,
    );
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
  });

  test("leaves a fast 4xx slow-list response untraced but records the histogram", async () => {
    const meter = createMockMeter();
    const { app, mockTracer } = buildApp({
      slowList: ["GET-/api/status"],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
    });

    const res = await app.inject({ method: "GET", url: "/api/status" });

    expect(res.statusCode).toBe(400);
    expect(mockTracer.startSpan).not.toHaveBeenCalled();
    expect(meter.histogram.record).toHaveBeenCalledTimes(1);
    const [, attributes] = meter.histogram.record.mock.calls[0];
    expect(attributes).toEqual({
      "http.request.method": "GET",
      "url.scheme": "http",
      "network.protocol.version": "1.1",
      "http.route": "/api/status",
      "http.response.status_code": 400,
    });
  });

  test("materializes an ERROR span on a thrown 4xx error", async () => {
    const meter = createMockMeter();
    const { app, mockTracer, mockSpan, mockLogger } = buildApp({
      slowList: ["GET-/api/forbidden"],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      standardMeter: meter as any,
    });

    const res = await app.inject({ method: "GET", url: "/api/forbidden" });

    expect(res.statusCode).toBe(403);
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    const [name, , options] = mockTracer.startSpan.mock.calls[0];
    expect(name).toBe("GET-/api/forbidden");
    expect(options.startTime).toBeInstanceOf(Date);
    expect(mockSpan.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
    });
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("error.type", "Error");
    expect(mockSpan.recordException).toHaveBeenCalledTimes(1);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "http.response.status_code",
      403,
    );
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.warn).toHaveBeenCalledTimes(1);
    const [, attributes] = meter.histogram.record.mock.calls[0];
    expect(attributes).toEqual({
      "http.request.method": "GET",
      "url.scheme": "http",
      "network.protocol.version": "1.1",
      "http.route": "/api/forbidden",
      "http.response.status_code": 403,
      "error.type": "Error",
    });
  });

  test("materializes an ERROR span and logs at error level on a thrown 5xx error", async () => {
    const { app, mockTracer, mockSpan, mockLogger } = buildApp({
      slowList: ["GET-/api/error-test"],
    });

    const res = await app.inject({ method: "GET", url: "/api/error-test" });

    expect(res.statusCode).toBe(500);
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    expect(mockSpan.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
    });
    expect(mockSpan.recordException).toHaveBeenCalledTimes(1);
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
    const moduleLogger = mockLogger.createModuleLogger.mock.results[0].value;
    expect(moduleLogger.error).toHaveBeenCalledTimes(1);
  });

  test("materializes an ERROR span on client abort regardless of the threshold", async () => {
    const { app, mockTracer, mockSpan } = buildApp(
      { slowList: ["GET-/api/hang"], slowThresholdMs: 10_000 },
      undefined,
    );
    const port = await listen(app);
    try {
      await new Promise<void>((resolve) => {
        const req = http.get(
          { host: "127.0.0.1", port, path: "/api/hang" },
          () => resolve(),
        );
        req.on("error", () => resolve());
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 50);
      });
      await waitFor(() => {
        expect(mockSpan.end).toHaveBeenCalledTimes(1);
      });
      expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
      const [name, , options] = mockTracer.startSpan.mock.calls[0];
      expect(name).toBe("GET-/api/hang");
      expect(options.startTime).toBeInstanceOf(Date);
      expect(mockSpan.setStatus).toHaveBeenCalledWith({
        code: SpanStatusCode.ERROR,
      });
      expect(mockSpan.setAttribute).toHaveBeenCalledWith(
        "error.type",
        "client_abort",
      );
    } finally {
      await app.close();
    }
  });

  test("materializes an ERROR span on connection timeout regardless of the threshold", async () => {
    const { app, mockTracer, mockSpan } = buildApp(
      { slowList: ["GET-/api/hang"], slowThresholdMs: 10_000 },
      { connectionTimeout: 100 },
    );
    const port = await listen(app);
    try {
      const client = http.get({ host: "127.0.0.1", port, path: "/api/hang" });
      client.on("error", () => {});
      await waitFor(() => {
        expect(mockSpan.end).toHaveBeenCalledTimes(1);
      });
      expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
      expect(mockSpan.setStatus).toHaveBeenCalledWith({
        code: SpanStatusCode.ERROR,
      });
      expect(mockSpan.setAttribute).toHaveBeenCalledWith(
        "error.type",
        "timeout",
      );
      client.destroy();
    } finally {
      await app.close();
    }
  });

  test("accepts slowThresholdMs 0 without warning and forces materialization", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      slowList: ["GET-/api/test"],
      slowThresholdMs: 0,
    });

    await app.inject({ method: "GET", url: "/api/test" });

    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    expect(warningsOf(mockLogger)).toEqual([]);
  });

  test("warns and falls back to 100 ms for an invalid slowThresholdMs", async () => {
    for (const invalid of [-1, NaN, Infinity, "100", null]) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { app, mockTracer, mockLogger } = buildApp({
        slowList: ["GET-/api/test"],
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        slowThresholdMs: invalid as any,
      });
      await app.inject({ method: "GET", url: "/api/test" });
      expect(mockTracer.startSpan).not.toHaveBeenCalled();
      const warnings = warningsOf(mockLogger);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("slowThresholdMs");
      expect(warnings[0]).toContain("100");
      await app.close();
    }
  });

  test("warns and ignores invalid slow-list options", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      slowList: "GET-/api/test" as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      slowListPrefix: [42, "", "  ", "GET-/api/f"] as any,
    });

    await app.inject({ method: "GET", url: "/api/files/123" });
    expect(mockTracer.startSpan).not.toHaveBeenCalled();

    await app.inject({ method: "GET", url: "/api/test" });
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);

    const warnings = warningsOf(mockLogger);
    expect(
      warnings.some((w) => w.includes('Invalid slowList "GET-/api/test"')),
    ).toBe(true);
    expect(
      warnings.some((w) => w.includes("Invalid slowListPrefix entry")),
    ).toBe(true);
  });

  test("materializes the span only once when a slow-list request errors then responds", async () => {
    const { app, mockTracer, mockSpan } = buildApp({
      slowList: ["GET-/api/error-test"],
    });

    await app.inject({ method: "GET", url: "/api/error-test" });

    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    expect(mockSpan.end).toHaveBeenCalledTimes(1);
    expect(mockSpan.recordException).toHaveBeenCalledTimes(1);
  });

  test("clears deferred request state after a fast slow-list response", async () => {
    const { app } = buildApp({ slowList: ["GET-/api/test"] });
    const captured: { span?: unknown; context?: unknown } = {};
    app.addHook("onResponse", async (req) => {
      captured.span = OTelRequestSpan(req);
      captured.context = OTelRequestContext(req);
    });

    await app.inject({ method: "GET", url: "/api/test" });

    expect(captured.span).toBeUndefined();
    expect(captured.context).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Multiple rootApiPath prefixes
// ---------------------------------------------------------------------------

describe("multiple rootApiPath prefixes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("traces paths under any configured prefix with segment boundaries", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      rootApiPath: ["/api", "/v2"],
    });
    app.get("/v2", async () => ({ ok: true }));
    app.get("/v2/data", async () => ({ ok: true }));

    await app.inject({ method: "GET", url: "/api/test" });
    await app.inject({ method: "GET", url: "/v2" });
    await app.inject({ method: "GET", url: "/v2/data" });
    await app.inject({ method: "GET", url: "/v2x" });
    await app.inject({ method: "GET", url: "/apiary/x" });

    expect(mockTracer.startSpan).toHaveBeenCalledTimes(3);
    expect(warningsOf(mockLogger)).toEqual([]);
  });

  test("normalizes array entries, deduplicates them and warns once per normalized entry", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      rootApiPath: [" api/ ", "/api", "v3"],
    });
    app.get("/v3/data", async () => ({ ok: true }));

    await app.inject({ method: "GET", url: "/api/test" });
    await app.inject({ method: "GET", url: "/v3/data" });

    expect(mockTracer.startSpan).toHaveBeenCalledTimes(2);
    const warnings = warningsOf(mockLogger);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('normalized to "/api"');
    expect(warnings[1]).toContain('normalized to "/v3"');
  });

  test("warns and ignores non-string entries while keeping valid prefixes", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rootApiPath: ["/v2", 42 as any],
    });
    app.get("/v2/data", async () => ({ ok: true }));

    await app.inject({ method: "GET", url: "/v2/data" });
    await app.inject({ method: "GET", url: "/api/test" });

    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    const warnings = warningsOf(mockLogger);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Invalid rootApiPath entry");
  });

  test("warns and falls back to /api for an empty array", async () => {
    const { app, mockTracer, mockLogger } = buildApp({ rootApiPath: [] });

    await app.inject({ method: "GET", url: "/api/test" });
    await app.inject({ method: "GET", url: "/v2/data" });

    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    const warnings = warningsOf(mockLogger);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("rootApiPath");
    expect(warnings[0]).toContain('"/api"');
  });

  test("warns and falls back to /api when every array entry is invalid", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rootApiPath: [42 as any, null as any],
    });

    await app.inject({ method: "GET", url: "/api/test" });

    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    const warnings = warningsOf(mockLogger);
    expect(warnings.some((w) => w.includes("Invalid rootApiPath entry"))).toBe(
      true,
    );
    expect(warnings.some((w) => w.includes('falling back to "/api"'))).toBe(
      true,
    );
  });

  test("traces every path when / is one of the prefixes", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      rootApiPath: ["/", "/api"],
    });
    app.get("/outside", async () => ({ ok: true }));

    await app.inject({ method: "GET", url: "/outside" });

    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    expect(warningsOf(mockLogger)).toEqual([]);
  });

  test("applies the decoded boundary to every prefix", async () => {
    const { app, mockTracer } = buildApp({ rootApiPath: ["/api", "/v2"] });
    app.get("/v2/data", async () => ({ ok: true }));

    const res = await app.inject({ method: "GET", url: "/%762/data" });

    expect(res.statusCode).toBe(200);
    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// serverAddress option
// ---------------------------------------------------------------------------

describe("serverAddress option", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function attributesOf(
    mockSpan: ReturnType<typeof createMockSpan>,
    name: string,
  ): unknown[] {
    return mockSpan.setAttribute.mock.calls
      .filter((call) => call[0] === name)
      .map((call) => call[1]);
  }

  test("overrides server.address and server.port for every traced span", async () => {
    const { app, mockSpan, mockLogger } = buildApp({
      serverAddress: { address: " api.internal ", port: 8443 },
    });

    await app.inject({
      method: "GET",
      url: "/api/test",
      headers: { host: "client.example:3000" },
    });

    expect(attributesOf(mockSpan, "server.address")).toEqual(["api.internal"]);
    expect(attributesOf(mockSpan, "server.port")).toEqual([8443]);
    expect(attributesOf(mockSpan, "url.scheme")).toEqual(["http"]);
    expect(warningsOf(mockLogger)).toEqual([]);
  });

  test("overrides only the provided field and keeps the request-derived one", async () => {
    const portOnly = buildApp({ serverAddress: { port: 9999 } });
    await portOnly.app.inject({
      method: "GET",
      url: "/api/test",
      headers: { host: "client.example:3000" },
    });
    expect(attributesOf(portOnly.mockSpan, "server.address")).toEqual([
      "client.example",
    ]);
    expect(attributesOf(portOnly.mockSpan, "server.port")).toEqual([9999]);

    const addressOnly = buildApp({
      serverAddress: { address: "[2001:db8::1]" },
    });
    await addressOnly.app.inject({
      method: "GET",
      url: "/api/test",
      headers: { host: "client.example:3000" },
    });
    expect(attributesOf(addressOnly.mockSpan, "server.address")).toEqual([
      "2001:db8::1",
    ]);
    expect(attributesOf(addressOnly.mockSpan, "server.port")).toEqual([3000]);
  });

  test("accepts port 0 without warning", async () => {
    const { app, mockSpan, mockLogger } = buildApp({
      serverAddress: { port: 0 },
    });

    await app.inject({ method: "GET", url: "/api/test" });

    expect(attributesOf(mockSpan, "server.port")).toEqual([0]);
    expect(warningsOf(mockLogger)).toEqual([]);
  });

  test("warns and ignores a non-object serverAddress", async () => {
    for (const invalid of [42, "api", null, []]) {
      const { app, mockSpan, mockLogger } = buildApp({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        serverAddress: invalid as any,
      });

      await app.inject({
        method: "GET",
        url: "/api/test",
        headers: { host: "client.example:3000" },
      });

      expect(attributesOf(mockSpan, "server.address")).toEqual([
        "client.example",
      ]);
      expect(attributesOf(mockSpan, "server.port")).toEqual([3000]);
      const warnings = warningsOf(mockLogger);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("Invalid serverAddress");
      await app.close();
    }
  });

  test("warns and ignores an invalid address while keeping a valid port", async () => {
    for (const address of [42, "", "   "]) {
      const { app, mockSpan, mockLogger } = buildApp({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        serverAddress: { address: address as any, port: 1234 },
      });

      await app.inject({
        method: "GET",
        url: "/api/test",
        headers: { host: "client.example:3000" },
      });

      expect(attributesOf(mockSpan, "server.address")).toEqual([
        "client.example",
      ]);
      expect(attributesOf(mockSpan, "server.port")).toEqual([1234]);
      const warnings = warningsOf(mockLogger);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("serverAddress.address");
      await app.close();
    }
  });

  test("warns and ignores invalid ports while keeping the request-derived port", async () => {
    for (const port of ["80", 3.5, NaN, Infinity, -1, 65536]) {
      const { app, mockSpan, mockLogger } = buildApp({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        serverAddress: { port: port as any },
      });

      await app.inject({
        method: "GET",
        url: "/api/test",
        headers: { host: "client.example:3000" },
      });

      expect(attributesOf(mockSpan, "server.address")).toEqual([
        "client.example",
      ]);
      expect(attributesOf(mockSpan, "server.port")).toEqual([3000]);
      const warnings = warningsOf(mockLogger);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("serverAddress.port");
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// excludeRoutes option
// ---------------------------------------------------------------------------

describe("excludeRoutes option", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("excludes an exact route template for the configured method only", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      excludeRoutes: [{ route: "/api/files/:id", method: "get" }],
    });
    app.post("/api/files/:id", async () => ({ ok: true }));

    await app.inject({ method: "GET", url: "/api/files/42" });
    await app.inject({ method: "POST", url: "/api/files/42" });
    await app.inject({ method: "GET", url: "/api/test" });

    expect(mockTracer.startSpan).toHaveBeenCalledTimes(2);
    expect(mockTracer.startSpan.mock.calls.map((call) => call[0])).toEqual([
      "POST-/api/files/_id",
      "GET-/api/test",
    ]);
    expect(warningsOf(mockLogger)).toEqual([]);
  });

  test("excludes every method when the method is omitted or *", async () => {
    const anyMethod = buildApp({
      excludeRoutes: [{ route: "/api/test" }],
    });
    await anyMethod.app.inject({ method: "GET", url: "/api/test" });
    expect(anyMethod.mockTracer.startSpan).not.toHaveBeenCalled();

    const wildcardMethod = buildApp({
      excludeRoutes: [{ route: " /api/test ", method: "*" }],
    });
    await wildcardMethod.app.inject({ method: "GET", url: "/api/test" });
    expect(wildcardMethod.mockTracer.startSpan).not.toHaveBeenCalled();
  });

  test("never excludes routes that are not listed or are unmatched", async () => {
    const { app, mockTracer } = buildApp({
      excludeRoutes: [{ route: "/api/other", method: "GET" }],
    });

    await app.inject({ method: "GET", url: "/api/test" });
    await app.inject({ method: "GET", url: "/api/unknown" });

    expect(mockTracer.startSpan).toHaveBeenCalledTimes(2);
  });

  test("warns and ignores a non-array excludeRoutes option", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      excludeRoutes: "/api/test" as any,
    });

    await app.inject({ method: "GET", url: "/api/test" });

    expect(mockTracer.startSpan).toHaveBeenCalledTimes(1);
    const warnings = warningsOf(mockLogger);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Invalid excludeRoutes");
  });

  test("warns and ignores invalid entries while applying valid duplicates", async () => {
    const { app, mockTracer, mockLogger } = buildApp({
      excludeRoutes: [
        42,
        null,
        [],
        { route: 123 },
        { route: "" },
        { route: "api/test" },
        { route: "/api/test", method: 123 },
        { route: "/api/test", method: "" },
        { route: "/api/test", method: "bad method" },
        { route: "/api/test", method: "GET" },
        { route: "/api/test", method: "get" },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any,
    });

    await app.inject({ method: "GET", url: "/api/test" });

    expect(mockTracer.startSpan).not.toHaveBeenCalled();
    const warnings = warningsOf(mockLogger);
    expect(warnings).toHaveLength(9);
    expect(
      warnings.every((warning) => warning.includes("Invalid excludeRoutes")),
    ).toBe(true);
  });
});
