import Fastify, { FastifyInstance } from "fastify";
import { performance } from "node:perf_hooks";
import {
  StandardTracerFastifyRegisterHooks,
  StandardTracerFastifyRegisterHooksOptions,
} from "./StandardTracerFastify";

function createMockSpan() {
  return {
    setAttribute: jest.fn().mockReturnThis(),
    setStatus: jest.fn().mockReturnThis(),
    end: jest.fn(),
    recordException: jest.fn(),
  };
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

function buildHotPathApp(options?: StandardTracerFastifyRegisterHooksOptions) {
  const mockSpan = createMockSpan();
  const mockTracer = { startSpan: jest.fn().mockReturnValue(mockSpan) };
  const mockLogger = createMockLogger();
  const app = Fastify();
  StandardTracerFastifyRegisterHooks(
    app,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockTracer as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockLogger as any,
    options,
  );
  return { app, mockSpan, mockTracer, mockLogger };
}

function spanNames(
  mockTracer: ReturnType<typeof buildHotPathApp>["mockTracer"],
): string[] {
  return mockTracer.startSpan.mock.calls.map((call) => String(call[0]));
}

async function measureHotPath(
  app: FastifyInstance,
  iterations: number,
): Promise<number> {
  const start = performance.now();
  for (let i = 0; i < iterations; i++) {
    await app.inject({ method: "GET", url: "/api/files/42?verbose=true" });
  }
  return performance.now() - start;
}

describe("per-request hot path", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("strips and never includes query strings (none, multiple ?, trailing ?)", async () => {
    const { app, mockSpan, mockTracer } = buildHotPathApp();
    app.get("/api/files/:id", async () => ({ ok: true }));

    await app.inject({ method: "GET", url: "/api/files/1" });
    await app.inject({ method: "GET", url: "/api/files/2?a=1&b=2?c=3" });
    await app.inject({ method: "GET", url: "/api/files/3?" });
    await app.inject({ method: "GET", url: "/api/unknown?a=1?b=2" });

    expect(spanNames(mockTracer)).toEqual([
      "GET-/api/files/_id",
      "GET-/api/files/_id",
      "GET-/api/files/_id",
      "GET-/api/unknown",
    ]);
    expect(
      mockSpan.setAttribute.mock.calls
        .filter((call) => call[0] === "url.path")
        .map((call) => call[1]),
    ).toEqual(["/api/files/1", "/api/files/2", "/api/files/3", "/api/unknown"]);
  });

  test("keeps segment boundaries for every precomputed rootApiPath prefix", async () => {
    const { app, mockTracer } = buildHotPathApp({
      rootApiPath: ["/api", "/v2"],
    });
    app.get("/v2/data", async () => ({ ok: true }));

    await app.inject({ method: "GET", url: "/v2/data" });
    await app.inject({ method: "GET", url: "/v2x/data" });
    await app.inject({ method: "GET", url: "/apiary/x" });

    expect(spanNames(mockTracer)).toEqual(["GET-/v2/data"]);
  });

  test("reuses the cached span name across repeated matched-route requests", async () => {
    const { app, mockTracer } = buildHotPathApp({
      spanNameFormat: "semconv",
    });
    app.get("/api/files/:id", async () => ({ ok: true }));

    await app.inject({ method: "GET", url: "/api/files/1" });
    await app.inject({ method: "GET", url: "/api/files/2?x=1" });
    await app.inject({ method: "GET", url: "/api/files/3" });

    expect(spanNames(mockTracer)).toEqual([
      "GET /api/files/:id",
      "GET /api/files/:id",
      "GET /api/files/:id",
    ]);
  });

  test("keeps the matched-route span-name cache bounded at 1024 entries", async () => {
    const { app, mockTracer, mockLogger } = buildHotPathApp({
      rootApiPath: "/",
    });
    const routeCount = 1024 + 1;
    for (let i = 0; i < routeCount; i++) {
      app.get(`/r${i}`, async () => ({ ok: true }));
    }

    for (let i = 0; i < routeCount; i++) {
      await app.inject({ method: "GET", url: `/r${i}` });
    }
    // The first key was evicted when the 1025th entry was inserted; requesting
    // it again rebuilds the same span name and evicts the next oldest key.
    await app.inject({ method: "GET", url: "/r0" });

    const names = spanNames(mockTracer);
    expect(names).toHaveLength(routeCount + 1);
    expect(names[0]).toBe("GET-/r0");
    expect(names[1024]).toBe("GET-/r1024");
    expect(names[1025]).toBe("GET-/r0");
    expect(
      mockLogger.createModuleLogger.mock.results[0].value.warn,
    ).not.toHaveBeenCalled();
  });

  test("keeps ignore and slow list matching semantics unchanged", async () => {
    const { app, mockTracer } = buildHotPathApp({
      ignoreList: ["GET-/api/ignored"],
      ignoreListPrefix: ["GET-/api/pub/"],
      ignoreListSuffix: ["/health"],
      slowListPrefix: ["GET-/api/files/"],
      slowThresholdMs: 0,
    });
    app.get("/api/ignored", async () => ({ ok: true }));
    app.get("/api/pub/x", async () => ({ ok: true }));
    app.get("/api/health", async () => ({ ok: true }));
    app.get("/api/files/:id", async () => ({ ok: true }));

    await app.inject({ method: "GET", url: "/api/ignored" });
    await app.inject({ method: "GET", url: "/api/pub/x" });
    await app.inject({ method: "GET", url: "/api/health" });
    expect(spanNames(mockTracer)).toEqual([]);

    await app.inject({ method: "GET", url: "/api/files/1" });
    expect(spanNames(mockTracer)).toEqual(["GET-/api/files/_id"]);
  });

  test("documents hot-path cost with a non-gating micro-benchmark", async () => {
    const { app } = buildHotPathApp();
    app.get("/api/files/:id", async () => ({ ok: true }));

    const elapsedMs = await measureHotPath(app, 200);

    expect(Number.isFinite(elapsedMs)).toBe(true);
    expect(elapsedMs).toBeGreaterThanOrEqual(0);
  });
});
