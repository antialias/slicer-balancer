/** The command line: `slicer-balancer [--env-file <file>]... [--version] [--help]`. Settings come
 * from the environment (README, "Settings"); --env-file loads a file of them first. */

export type Cli =
  | { kind: "run"; envFiles: string[] }
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "error"; message: string };

export function parseArgs(argv: string[]): Cli {
  const envFiles: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") return { kind: "help" };
    if (a === "--version" || a === "-v") return { kind: "version" };
    if (a === "--env-file") {
      const file = argv[++i];
      if (!file) return { kind: "error", message: "--env-file needs a file" };
      envFiles.push(file);
    } else if (a.startsWith("--env-file=")) {
      const file = a.slice("--env-file=".length);
      if (!file) return { kind: "error", message: "--env-file needs a file" };
      envFiles.push(file);
    } else {
      return { kind: "error", message: `unknown argument: ${a}` };
    }
  }
  return { kind: "run", envFiles };
}

export const HELP = `slicer-balancer: one address in front of several OrcaSlicer workers.

Usage: slicer-balancer [--env-file <file>]...

Settings are environment variables; --env-file loads them from a file first (KEY=value lines),
and the environment wins over the file. The two you need:

  SLICER_WORKERS=desktop,server                 the workers, in order of preference
  SLICER_WORKER_DESKTOP_URL=http://host:3000    each one's address (and _CAPACITY, _LABEL)

Also PORT (3000) and DATA_DIR (./data), and the rest in the README:
https://github.com/antialias/slicer-balancer#settings`;
