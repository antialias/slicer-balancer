/**
 * An in-process fake of one orca-slicer-api worker (THH's docker/orca-slicer-api/server/app.py's wire
 * contract): POST /slice, WS /slice/{id}/events (replay + live), GET /slice/{id}, /result, DELETE,
 * /health, /profiles. Scriptable per submitted job: delay, progress details, done / slicer failure /
 * infrastructure death, drop the WS mid-slice, or die / restart the whole worker.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export type Ending =
  | { kind: "done"; report?: Record<string, unknown>; result?: Buffer }
  | { kind: "failed"; error: string; diagnostic: Record<string, unknown> };

export interface Plan {
  /** Progress details emitted as {"stage":"running","detail":…}; first is "starting slicer". */
  details?: string[];
  /** Gap between events. */
  stepMs?: number;
  /** Awaited before the terminal event (lets a test act mid-slice). */
  gate?: Promise<void>;
  ending?: Ending;
  /** Close every event socket of this job once, when it has this many events (the job carries on). */
  dropWsAfter?: number;
}

interface FakeJob {
  id: string;
  status: "queued" | "running" | "done" | "failed";
  events: Record<string, unknown>[];
  report: unknown;
  error: string | null;
  diagnostic: unknown;
  result: Buffer | null;
  sockets: Set<WebSocket>;
  cancelled: boolean;
}

export class FakeWorker {
  readonly name: string;
  server: http.Server;
  private wss = new WebSocketServer({ noServer: true });
  private jobs = new Map<string, FakeJob>();
  private seq = 0;
  port = 0;
  /** What /health answers; null = 500. */
  health: { ok: boolean; orcaVersion?: string } | null = { ok: true };
  /** Plan for the next submits (shifted per POST); default = a quick done. */
  plans: Plan[] = [];
  defaultPlan: Plan = {};
  /** Answer POST /slice with this status instead of accepting (e.g. 503, 400). */
  refuseWith: number | null = null;
  posts = 0;
  /** Slices whose "Orca" is still running, record or not. */
  orcaRunning = 0;
  /** Delay before answering POST /slice (the job exists from the start, as an upload in flight). */
  postDelayMs = 0;
  /** Accept profile requests and never answer (a PC switched off mid-connect). */
  hangProfiles = false;
  /** Delay before answering a profile GET (a busy NAS). */
  profileDelayMs = 0;
  wsConnects = 0;
  private rawSockets = new Set<import("node:net").Socket>();
  /** A silent loss (Wi-Fi gone, no RST): open sockets stop reading, new connections are dropped. */
  muted = false;
  deletes: string[] = [];
  profileWrites = 0;
  readonly profiles = new Map<string, unknown>([["filaments/pla-basic", { name: "pla-basic" }]]);

  constructor(name: string) {
    this.name = name;
    this.server = this.makeServer();
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(port = 0): Promise<this> {
    await new Promise<void>((r) => this.server.listen(port, "127.0.0.1", () => r()));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  /** The worker vanishes: every connection cut, the port refuses. */
  async kill(): Promise<void> {
    for (const s of this.rawSockets) s.destroy();
    this.rawSockets.clear();
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** A worker restart: same port, no jobs. */
  async restart(): Promise<void> {
    for (const j of this.jobs.values()) j.cancelled = true;
    await this.kill();
    this.jobs.clear();
    this.server = this.makeServer();
    this.wss = new WebSocketServer({ noServer: true });
    await this.start(this.port);
  }

  mute(): void {
    this.muted = true;
    for (const j of this.jobs.values())
      for (const s of j.sockets) (s as unknown as { _socket: { pause(): void } })._socket.pause();
  }

  forget(): void {
    for (const j of this.jobs.values()) {
      j.cancelled = true; // a restart does kill Orca
      for (const s of j.sockets) s.terminate();
    }
    this.jobs.clear();
  }

  jobCount(): number {
    return this.jobs.size;
  }

  private emit(job: FakeJob, ev: Record<string, unknown>): void {
    job.events.push(ev);
    for (const s of job.sockets) s.send(JSON.stringify(ev));
  }

  /** Like the real worker: DELETE drops the record and cancels the job's task, but its Orca
   * subprocess runs on to its end, occupying the machine (orcaRunning) with nobody listening.
   * Only a worker restart (forget/restart) really kills it. */
  private async run(job: FakeJob, plan: Plan): Promise<void> {
    this.orcaRunning += 1;
    try {
      await this.runInner(job, plan);
    } finally {
      this.orcaRunning -= 1;
    }
  }

  private async runInner(job: FakeJob, plan: Plan): Promise<void> {
    const step = plan.stepMs ?? 10;
    const wait = () => new Promise((r) => setTimeout(r, step));
    await wait();
    job.status = "running";
    for (const d of ["starting slicer", ...(plan.details ?? ["Generating walls", "Exporting G-code"])]) {
      if (job.cancelled) return;
      this.emit(job, { stage: "running", detail: d });
      if (plan.dropWsAfter !== undefined && job.events.length === plan.dropWsAfter) {
        for (const s of job.sockets) s.terminate();
      }
      await wait();
    }
    if (plan.gate) await plan.gate;
    if (job.cancelled) return;
    const end = plan.ending ?? { kind: "done" };
    if (end.kind === "done") {
      job.status = "done";
      job.report = end.report ?? { warnings: [], printTimeS: 600, filamentG: 3.2, filamentMm: 1000 };
      job.result = end.result ?? Buffer.from(`sliced-by-${this.name}`);
      this.emit(job, { stage: "done", report: job.report });
    } else {
      job.status = "failed";
      job.error = end.error;
      job.diagnostic = end.diagnostic;
      job.report = { warnings: [] };
      this.emit(job, { stage: "failed", error: end.error, diagnostic: end.diagnostic, report: job.report });
    }
    for (const s of job.sockets) s.close();
  }

  private makeServer(): http.Server {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => this.handle(req, res, Buffer.concat(chunks)));
    });
    server.on("connection", (socket) => {
      if (this.muted) return void socket.destroy();
      this.rawSockets.add(socket);
      socket.on("close", () => this.rawSockets.delete(socket));
    });
    server.on("upgrade", (req, socket, head) => {
      this.wsConnects += 1;
      const m = /^\/slice\/([^/]+)\/events$/.exec(req.url ?? "");
      if (!m) return socket.destroy();
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        const job = this.jobs.get(m[1]);
        if (!job) {
          ws.send(JSON.stringify({ stage: "failed", error: "unknown job", report: null }));
          ws.close();
          return;
        }
        for (const ev of job.events) ws.send(JSON.stringify(ev));
        if (job.status === "done" || job.status === "failed") return void ws.close();
        job.sockets.add(ws);
        ws.on("close", () => job.sockets.delete(ws));
      });
    });
    return server;
  }

  private send(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer): void {
    const url = req.url ?? "/";
    const m = /^\/slice\/([^/]+)(\/result)?$/.exec(url);
    if (url === "/health") {
      if (!this.health) return this.send(res, 500, { message: "boom" });
      return this.send(res, 200, this.health);
    }
    if (url === "/slice" && req.method === "POST") {
      this.posts += 1;
      if (this.refuseWith) return this.send(res, this.refuseWith, { message: `refused by ${this.name}` });
      if (!body.includes('name="file"')) return this.send(res, 400, { message: "Model file is required for slicing" });
      const id = `${this.name}-${++this.seq}`;
      const job: FakeJob = {
        id,
        status: "queued",
        events: [],
        report: null,
        error: null,
        diagnostic: null,
        result: null,
        sockets: new Set(),
        cancelled: false,
      };
      this.jobs.set(id, job);
      this.emit(job, { stage: "queued" });
      void this.run(job, this.plans.shift() ?? this.defaultPlan);
      if (this.postDelayMs) return void setTimeout(() => this.send(res, 202, { jobId: id }), this.postDelayMs);
      return this.send(res, 202, { jobId: id });
    }
    if (m && req.method === "GET" && !m[2]) {
      const job = this.jobs.get(m[1]);
      if (!job) return this.send(res, 404, { message: "unknown job" });
      return this.send(res, 200, {
        status: job.status,
        stage: job.status === "queued" ? null : "running",
        report: job.report,
        error: job.error,
        diagnostic: job.diagnostic,
      });
    }
    if (m && req.method === "GET" && m[2]) {
      const job = this.jobs.get(m[1]);
      if (!job) return this.send(res, 404, { message: "unknown job" });
      if (job.status !== "done") return this.send(res, 409, { message: `job is ${job.status}, not done` });
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": 'attachment; filename="result.3mf"',
      });
      return void res.end(job.result);
    }
    if (m && req.method === "DELETE") {
      this.deletes.push(m[1]);
      const job = this.jobs.get(m[1]);
      this.jobs.delete(m[1]); // the record goes; the "Orca" in run() does not
      if (job) for (const s of job.sockets) s.terminate();
      res.writeHead(204);
      return void res.end();
    }
    const p = /^\/profiles\/([^/]+)(?:\/([^/]+))?$/.exec(url);
    if (p) {
      if (this.hangProfiles) return;
      if (req.method !== "GET") {
        this.profileWrites += 1;
        return this.send(res, 201, { name: "x" });
      }
      const answer = (): void => {
        if (!p[2]) return this.send(res, 200, [...this.profiles.keys()].filter((k) => k.startsWith(`${p[1]}/`)).map((k) => k.split("/")[1]));
        const prof = this.profiles.get(`${p[1]}/${p[2]}`);
        return prof ? this.send(res, 200, prof) : this.send(res, 500, { message: "Failed to read setting" });
      };
      if (this.profileDelayMs > 0) return void setTimeout(answer, this.profileDelayMs);
      return answer();
    }
    this.send(res, 404, { detail: "Not Found" });
  }
}
