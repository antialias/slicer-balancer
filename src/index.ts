/** Entrypoint: read env, re-attach any in-flight jobs, serve on PORT. */
import { buildApp } from "./app";
import { loadConfig } from "./config";
import { log } from "./log";

const config = loadConfig();
const app = buildApp(config);
app.server.listen(config.port, () => {
  log("slicer-balancer listening", {
    port: config.port,
    ladder: config.workers.map((w) => `${w.name}@${w.url}/${Number.isFinite(w.capacity) ? w.capacity : "unbounded"}`).join(","),
    budget_s: config.jobBudgetMs / 1000,
    expected_orca: config.expectedOrcaVersion ?? "-",
  });
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    log("shutting down", { signal: sig });
    // In-flight rows stay non-terminal on disk; the next boot re-attaches them.
    void app.close().finally(() => process.exit(0));
  });
}
