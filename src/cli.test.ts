import { describe, expect, it } from "vitest";
import { parseArgs } from "./cli";
import { loadConfig } from "./config";

describe("the command line", () => {
  it("runs with no arguments", () => {
    expect(parseArgs([])).toEqual({ kind: "run", envFiles: [] });
  });

  it("takes --env-file in both spellings, in order", () => {
    expect(parseArgs(["--env-file", "a.env", "--env-file=b.env"])).toEqual({ kind: "run", envFiles: ["a.env", "b.env"] });
  });

  it("answers --help and --version", () => {
    expect(parseArgs(["--help"]).kind).toBe("help");
    expect(parseArgs(["-h"]).kind).toBe("help");
    expect(parseArgs(["--version"]).kind).toBe("version");
    expect(parseArgs(["--env-file", "a.env", "-v"]).kind).toBe("version");
  });

  it("refuses an unknown argument and an --env-file with no file", () => {
    expect(parseArgs(["--port", "3000"])).toEqual({ kind: "error", message: "unknown argument: --port" });
    expect(parseArgs(["--env-file"])).toEqual({ kind: "error", message: "--env-file needs a file" });
    expect(parseArgs(["--env-file="])).toEqual({ kind: "error", message: "--env-file needs a file" });
  });

  it("keeps its job store in ./data unless DATA_DIR says otherwise", () => {
    const workers = { SLICER_WORKERS: "a", SLICER_WORKER_A_URL: "http://a:3000" };
    expect(loadConfig(workers).dataDir).toBe("data");
    expect(loadConfig({ ...workers, DATA_DIR: "/data" }).dataDir).toBe("/data");
  });
});
