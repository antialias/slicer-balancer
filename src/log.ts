/** One line per fact: `<msg> key=value …` on stdout (docker logs). Quiet under tests unless
 * SLICER_DISPATCH_LOG is set, so vitest output stays readable. */
const quiet = process.env.VITEST !== undefined && !process.env.SLICER_DISPATCH_LOG;

export function formatLog(msg: string, fields: Record<string, unknown> = {}): string {
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => {
      const s = typeof v === "string" ? v : JSON.stringify(v);
      return `${k}=${/[\s"=]/.test(s) ? JSON.stringify(s) : s}`;
    });
  return [msg, ...parts].join(" ");
}

export function log(msg: string, fields: Record<string, unknown> = {}): void {
  if (!quiet) console.log(formatLog(msg, fields));
}
