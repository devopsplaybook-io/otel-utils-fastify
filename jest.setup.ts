// Keep this list in sync with common-utils TestEnvironment: otel-utils-fastify
// cannot depend on common-utils without creating a dependency cycle.
const TEST_ENV_PREFIXES = [
  "OPENTELEMETRY_",
  "OTEL_",
  "PLANNER_",
  "NOTIFICATIONS_",
  "KUBERNETES_WEB_TOKEN_",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GIT_",
];
const TEST_ENV_NAMES = ["DATA_DIR", "CONFIG_FILE"];

function clearConfigEnvironment(): void {
  for (const key of Object.keys(process.env)) {
    if (
      TEST_ENV_NAMES.includes(key) ||
      TEST_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      delete process.env[key];
    }
  }
}

clearConfigEnvironment();
beforeEach(() => {
  clearConfigEnvironment();
});
