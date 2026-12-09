#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/** Entrypoint: read the command line and env, re-attach any in-flight jobs, serve on PORT. */
import { version } from "../package.json";
import { buildApp } from "./app";
import { HELP, parseArgs } from "./cli";
import { loadConfig, type Config } from "./config";
import { log } from "./log";

const cli = parseArgs(process.argv.slice(2));
if (cli.kind === "help") {
  console.log(HELP);
  process.exit(0);
}
if (cli.kind === "version") {
  console.log(version);
  process.exit(0);
}
if (cli.kind === "error") {
  console.error(`slicer-balancer: ${cli.message} (see --help)`);
  process.exit(2);
}

let config: Config;
try {
  for (const file of cli.envFiles) process.loadEnvFile(file);
  config = loadConfig();
} catch (err) {
  console.error(`slicer-balancer: ${(err as Error).message} (see --help)`);
  process.exit(2);
}

const app = buildApp(config);
app.server.listen(config.port, () => {
  log("slicer-balancer listening", {
    version,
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
