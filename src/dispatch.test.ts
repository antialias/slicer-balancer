/**
 * The dispatcher against in-process fake workers (plan §3.7, minus the runtime switch, which was
 * not built). Offline: everything listens on 127.0.0.1 with short timers.
 */
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type App } from "./app";
import { loadConfig, type Config } from "./config";
import { isInfraDeath } from "./dispatcher";
import { hasModelFile } from "./server";
import { FakeWorker } from "./testing/fakeWorker";

type Ev = Record<string, unknown>;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fakes(): Promise<{ attic: FakeWorker; nas: FakeWorker }> {
  const attic = await new FakeWorker("attic").start();
  const nas = await new FakeWorker("nas").start();
  cleanups.push(() => attic.kill().catch(() => {}), () => nas.kill().catch(() => {}));
  return { attic, nas };
}

function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "slicer-balancer-"));
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function config(attic: FakeWorker, nas: FakeWorker, over: Partial<Config> = {}, dataDir = tmpDir()): Config {
  return {
    port: 0,
    dataDir,
    workers: [
      { name: "attic", label: "Attic PC", url: attic.url, capacity: 1 },
      { name: "nas", label: "NAS", url: nas.url, capacity: Infinity },
    ],
    expectedOrcaVersion: "2.4.1",
    jobBudgetMs: 10_000,
    maxWaiting: 10,
    maxUploadBytes: 100 * 1024 * 1024,
    attemptCeilingMs: 60_000,
    profileBudgetMs: 1_000,
    healthIntervalMs: 50,
    healthTimeoutMs: 300,
    healthFailures: 2,
    busyRetryAfterS: 30,
    pageSubtitle: "slicer-balancer",
    cooldownMs: 2_000,
    jobTtlMs: 900_000,
    defaultSliceEstimateMs: 500,
    wsPingMs: 200,
    submitTimeoutMs: 1_000,
    statusTimeoutMs: 500,
    resultTimeoutMs: 1_000,
    wsOpenTimeoutMs: 500,
    ...over,
  };
}

interface Running {
  app: App;
  base: string;
  close(): Promise<void>;
}

async function start(cfg: Config): Promise<Running> {
  const app = buildApp(cfg);
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.close();
  };
  cleanups.push(close);
  await app.pool.pollAll();
  return { app, base, close };
}

const BOUNDARY = "testBoundary123";
function multipart(): { body: Buffer; type: string } {
  const body = Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="exportType"\r\n\r\n3mf\r\n` +
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="model.3mf"\r\nContent-Type: model/3mf\r\n\r\nPK-fake-model\r\n` +
      `--${BOUNDARY}--\r\n`,
  );
  return { body, type: `multipart/form-data; boundary=${BOUNDARY}` };
}

async function submit(base: string): Promise<string> {
  const { body, type } = multipart();
  const r = await fetch(`${base}/slice`, { method: "POST", body: new Uint8Array(body), headers: { "content-type": type } });
  expect(r.status).toBe(202);
  return ((await r.json()) as { jobId: string }).jobId;
}

/** Follow the caller's stream to its end, exactly as gateway/slicer.py does. */
function events(base: string, id: string): Promise<Ev[]> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/slice/${id}/events`);
    const out: Ev[] = [];
    ws.on("message", (m) => out.push(JSON.parse(m.toString()) as Ev));
    ws.on("close", () => resolve(out));
    ws.on("error", reject);
  });
}

const terminals = (evs: Ev[]) => evs.filter((e) => e.stage === "done" || e.stage === "failed");
const details = (evs: Ev[]) => evs.filter((e) => e.stage === "running").map((e) => e.detail);

async function result(base: string, id: string): Promise<{ status: number; body: string }> {
  const r = await fetch(`${base}/slice/${id}/result`);
  return { status: r.status, body: await r.text() };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

async function until(cond: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function assertNoWorkerNames(evs: Ev[], ...ws: FakeWorker[]): void {
  const text = JSON.stringify(evs);
  for (const w of ws) {
    expect(text).not.toContain(w.url);
    expect(text).not.toContain(String(w.port));
  }
  expect(text).not.toMatch(/\battic\b|\bnas\b|retry|failover/i);
}

describe("routing", () => {
  it("sends a job to the attic when both workers are free (ladder order)", async () => {
    const { attic, nas } = await fakes();
    const { base } = await start(config(attic, nas));
    const id = await submit(base);
    const evs = await events(base, id);
    expect(evs[0]).toEqual({ stage: "queued" });
    expect(details(evs)).toEqual(["starting slicer", "Generating walls", "Exporting G-code"]);
    expect(terminals(evs)).toHaveLength(1);
    expect(terminals(evs)[0].stage).toBe("done");
    expect((await result(base, id)).body).toBe("sliced-by-attic");
    expect([attic.posts, nas.posts]).toEqual([1, 0]);
  });

  it("sends the next job to the NAS while the attic is busy (attic capacity 1)", async () => {
    const { attic, nas } = await fakes();
    const gate = deferred();
    attic.plans.push({ gate: gate.promise });
    const { base } = await start(config(attic, nas));
    const a = await submit(base);
    await until(() => attic.posts === 1);
    const b = await submit(base);
    const evB = await events(base, b);
    expect(terminals(evB)[0].stage).toBe("done");
    expect((await result(base, b)).body).toBe("sliced-by-nas");
    gate.resolve();
    await events(base, a);
    expect((await result(base, a)).body).toBe("sliced-by-attic");
  });

  it("uses the NAS when the attic's health is down", async () => {
    const { attic, nas } = await fakes();
    attic.health = null;
    const { base } = await start(config(attic, nas));
    const id = await submit(base);
    await events(base, id);
    expect((await result(base, id)).body).toBe("sliced-by-nas");
    expect(attic.posts).toBe(0);
  });

  it("treats a reported orcaVersion that differs from the expected one as not up; an absent one is fine", async () => {
    const { attic, nas } = await fakes();
    attic.health = { ok: true, orcaVersion: "2.5.0" };
    nas.health = { ok: true }; // today's image: no version at all
    const { base, app } = await start(config(attic, nas));
    expect(app.pool.get("attic")!.up).toBe(false);
    expect(app.pool.get("attic")!.reason).toMatch(/2\.5\.0/);
    expect(app.pool.get("nas")!.up).toBe(true);
    const id = await submit(base);
    await events(base, id);
    expect((await result(base, id)).body).toBe("sliced-by-nas");
  });

  it("waits FIFO while no worker qualifies, then runs when one comes up", async () => {
    const { attic, nas } = await fakes();
    attic.health = null;
    nas.health = null;
    const { base, app } = await start(config(attic, nas));
    const a = await submit(base);
    const b = await submit(base);
    await new Promise((r) => setTimeout(r, 150));
    expect((await (await fetch(`${base}/slice/${a}`)).json()).status).toBe("queued");
    nas.health = { ok: true };
    await app.pool.pollAll();
    const [ea, eb] = await Promise.all([events(base, a), events(base, b)]);
    expect(terminals(ea)[0].stage).toBe("done");
    expect(terminals(eb)[0].stage).toBe("done");
    expect(nas.deletes.sort()).toEqual(["nas-1", "nas-2"]);
  });

  it("fails a job with a dispatch diagnostic when no worker is free within the budget", async () => {
    const { attic, nas } = await fakes();
    attic.health = null;
    nas.health = null;
    const { base } = await start(config(attic, nas, { jobBudgetMs: 400 }));
    const t0 = Date.now();
    const id = await submit(base);
    const evs = await events(base, id);
    expect(Date.now() - t0).toBeLessThan(2_000);
    const t = terminals(evs);
    expect(t).toHaveLength(1);
    expect(t[0].stage).toBe("failed");
    expect((t[0].diagnostic as Ev).component).toBe("dispatch");
    assertNoWorkerNames(evs, attic, nas);
  });
});

describe("failover", () => {
  it("re-runs a mid-slice worker death on the NAS; the caller sees one clean done and no worker name", async () => {
    const { attic, nas } = await fakes();
    const gate = deferred();
    attic.plans.push({ gate: gate.promise });
    const { base, app } = await start(config(attic, nas));
    const id = await submit(base);
    const evsP = events(base, id);
    await until(() => attic.jobCount() === 1);
    await new Promise((r) => setTimeout(r, 80)); // some attic progress relayed
    await attic.kill();
    const evs = await evsP;
    expect(terminals(evs)).toHaveLength(1);
    expect(terminals(evs)[0].stage).toBe("done");
    // The stage sequence restarts from "starting slicer" on the NAS.
    expect(details(evs).filter((d) => d === "starting slicer")).toHaveLength(2);
    expect((await result(base, id)).body).toBe("sliced-by-nas");
    assertNoWorkerNames(evs, attic, nas);
    expect(app.pool.get("attic")!.cooldownUntil).toBeGreaterThan(Date.now());
    const slices = (await (await fetch(`${base}/workers`)).json()).slices as Ev[];
    expect(slices.map((s) => [s.worker, String(s.outcome).split("(")[0]])).toEqual([
      ["nas", "done"],
      ["attic", "failover"],
    ]);
  });

  it("reconnects once to a dropped worker stream and carries on without re-running", async () => {
    const { attic, nas } = await fakes();
    attic.plans.push({ dropWsAfter: 2, stepMs: 30 });
    const { base } = await start(config(attic, nas));
    const id = await submit(base);
    const evs = await events(base, id);
    expect(terminals(evs)[0].stage).toBe("done");
    // Replayed events are not relayed twice.
    expect(details(evs)).toEqual(["starting slicer", "Generating walls", "Exporting G-code"]);
    expect((await result(base, id)).body).toBe("sliced-by-attic");
    expect(nas.posts).toBe(0);
    expect(attic.wsConnects).toBe(2);
  });

  it("notices a silent loss (no pong) and re-runs on the NAS", async () => {
    const { attic, nas } = await fakes();
    const gate = deferred();
    attic.plans.push({ gate: gate.promise });
    const { base } = await start(config(attic, nas));
    const id = await submit(base);
    const evsP = events(base, id);
    await until(() => attic.jobCount() === 1);
    await new Promise((r) => setTimeout(r, 80));
    attic.mute();
    const evs = await evsP;
    expect(terminals(evs)).toEqual([expect.objectContaining({ stage: "done" })]);
    expect((await result(base, id)).body).toBe("sliced-by-nas");
  });

  it("re-runs on the NAS when the attic restarts mid-slice and has lost the job", async () => {
    const { attic, nas } = await fakes();
    const gate = deferred();
    attic.plans.push({ gate: gate.promise });
    const { base } = await start(config(attic, nas));
    const id = await submit(base);
    const evsP = events(base, id);
    await until(() => attic.jobCount() === 1);
    await attic.restart();
    const evs = await evsP;
    expect(terminals(evs)[0].stage).toBe("done");
    expect((await result(base, id)).body).toBe("sliced-by-nas");
  });

  it("does not retry a deterministic slicer failure, and relays it verbatim", async () => {
    const { attic, nas } = await fakes();
    const diagnostic = { component: "slicer", exitCode: 155, detail: "wipe tower collides with object" };
    attic.plans.push({ ending: { kind: "failed", error: "slicer failed (exit 155): wipe tower", diagnostic } });
    const { base } = await start(config(attic, nas));
    const id = await submit(base);
    const evs = await events(base, id);
    const t = terminals(evs);
    expect(t).toHaveLength(1);
    expect(t[0]).toEqual({ stage: "failed", error: "slicer failed (exit 155): wipe tower", diagnostic, report: { warnings: [] } });
    expect(nas.posts).toBe(0);
    const snap = await (await fetch(`${base}/slice/${id}`)).json();
    expect(snap).toMatchObject({ status: "failed", error: "slicer failed (exit 155): wipe tower", diagnostic });
    expect((await result(base, id)).status).toBe(409);
  });

  it("retries an infrastructure death (exit 137) on the NAS", async () => {
    const { attic, nas } = await fakes();
    attic.plans.push({ ending: { kind: "failed", error: "slicer failed (exit 137)", diagnostic: { component: "slicer", exitCode: 137, detail: "Killed" } } });
    const { base } = await start(config(attic, nas));
    const id = await submit(base);
    const evs = await events(base, id);
    expect(terminals(evs)).toEqual([expect.objectContaining({ stage: "done" })]);
    expect((await result(base, id)).body).toBe("sliced-by-nas");
  });

  it("retries a refused/unreachable submit on the NAS and cools the attic down", async () => {
    const { attic, nas } = await fakes();
    attic.refuseWith = 503;
    const { base, app } = await start(config(attic, nas));
    const id = await submit(base);
    await events(base, id);
    expect((await result(base, id)).body).toBe("sliced-by-nas");
    expect(app.pool.accepting(app.pool.get("attic")!)).toBe(false);
    // While cooling down, the next job goes straight to the NAS.
    const id2 = await submit(base);
    await events(base, id2);
    expect([attic.posts, nas.posts]).toEqual([1, 2]);
  });

  it("does not retry a 4xx refusal of the request itself", async () => {
    const { attic, nas } = await fakes();
    attic.refuseWith = 400;
    const { base } = await start(config(attic, nas));
    const id = await submit(base);
    const t = terminals(await events(base, id));
    expect(t[0]).toMatchObject({ stage: "failed", error: "slice failed (HTTP 400): refused by attic" });
    expect(nas.posts).toBe(0);
  });

  it("fails fast instead of retrying when the remaining budget cannot fit a slice", async () => {
    const { attic, nas } = await fakes();
    const infra = { component: "slicer", exitCode: -9, detail: "Killed" };
    attic.plans.push({ stepMs: 100, ending: { kind: "failed", error: "slicer failed (exit -9)", diagnostic: infra } });
    // ~400 ms in, the attic dies; 400 + 800 (estimate) > 1000 budget → no retry, prompt failure.
    const { base } = await start(config(attic, nas, { jobBudgetMs: 1_000, defaultSliceEstimateMs: 800 }));
    const t0 = Date.now();
    const id = await submit(base);
    const evs = await events(base, id);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(terminals(evs)).toEqual([{ stage: "failed", error: "slicer failed (exit -9)", diagnostic: infra, report: { warnings: [] } }]);
    expect(nas.posts).toBe(0);
  });

  it("classifies infrastructure deaths", () => {
    expect(isInfraDeath({ diagnostic: { exitCode: 143 } })).toBe(true);
    expect(isInfraDeath({ diagnostic: { exitCode: 1, detail: "std::bad_alloc: out of memory" } })).toBe(true);
    expect(isInfraDeath({ diagnostic: { exitCode: 156, detail: "filament grouping" } })).toBe(false);
    expect(isInfraDeath({ diagnostic: { exitCode: 139 } })).toBe(false);
  });
});

describe("restart re-attach", () => {
  it("follows the worker's job again after a dispatcher restart (worker still has it)", async () => {
    const { attic, nas } = await fakes();
    const gate = deferred();
    attic.plans.push({ gate: gate.promise });
    const dataDir = tmpDir();
    const first = await start(config(attic, nas, {}, dataDir));
    const id = await submit(first.base);
    await until(() => first.app.store.getJob(id)?.workerEventsSeen === 4);
    await first.close();
    const second = await start(config(attic, nas, {}, dataDir));
    gate.resolve();
    const evs = await events(second.base, id);
    expect(terminals(evs)).toHaveLength(1);
    expect(terminals(evs)[0].stage).toBe("done");
    expect(details(evs)).toEqual(["starting slicer", "Generating walls", "Exporting G-code"]);
    expect((await result(second.base, id)).body).toBe("sliced-by-attic");
    expect([attic.posts, nas.posts]).toEqual([1, 0]);
  });

  it("re-runs the stored body on the next rung when the worker lost the job across the restart", async () => {
    const { attic, nas } = await fakes();
    const gate = deferred();
    attic.plans.push({ gate: gate.promise });
    const dataDir = tmpDir();
    const first = await start(config(attic, nas, {}, dataDir));
    const id = await submit(first.base);
    await until(() => first.app.store.getJob(id)?.workerJobId != null);
    await first.close();
    attic.forget();
    const second = await start(config(attic, nas, {}, dataDir));
    const evs = await events(second.base, id);
    expect(terminals(evs)).toEqual([expect.objectContaining({ stage: "done" })]);
    expect((await result(second.base, id)).body).toBe("sliced-by-nas");
  });

  it("re-queues a job that had not reached a worker", async () => {
    const { attic, nas } = await fakes();
    attic.health = null;
    nas.health = null;
    const dataDir = tmpDir();
    const first = await start(config(attic, nas, {}, dataDir));
    const id = await submit(first.base);
    await first.close();
    nas.health = { ok: true };
    const second = await start(config(attic, nas, {}, dataDir));
    const evs = await events(second.base, id);
    expect(evs[0]).toEqual({ stage: "queued" });
    expect(terminals(evs)[0].stage).toBe("done");
  });
});

describe("caller contract", () => {
  it("serves HauntBot-style polling, the result from its own copy, and DELETE", async () => {
    const { attic, nas } = await fakes();
    const { base } = await start(config(attic, nas));
    const id = await submit(base);
    let snap: Ev = {};
    await until(async () => {
      snap = (await (await fetch(`${base}/slice/${id}`)).json()) as Ev;
      return snap.status === "done";
    });
    expect(snap).toEqual({
      status: "done",
      stage: "running",
      report: { warnings: [], printTimeS: 600, filamentG: 3.2, filamentMm: 1000 },
      error: null,
      diagnostic: null,
    });
    // The dispatcher already freed the worker's copy; ours still serves.
    expect(attic.deletes).toEqual(["attic-1"]);
    await attic.kill();
    const r = await fetch(`${base}/slice/${id}/result`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toBe('attachment; filename="result.3mf"');
    expect(await r.text()).toBe("sliced-by-attic");
    expect((await fetch(`${base}/slice/${id}`, { method: "DELETE" })).status).toBe(204);
    expect((await fetch(`${base}/slice/${id}`)).status).toBe(404);
    expect((await result(base, id)).status).toBe(404);
  });

  it("answers 409 for a result before done", async () => {
    const { attic, nas } = await fakes();
    const gate = deferred();
    attic.plans.push({ gate: gate.promise });
    const { base } = await start(config(attic, nas));
    const id = await submit(base);
    await until(() => attic.jobCount() === 1);
    expect((await result(base, id)).status).toBe(409);
    gate.resolve();
  });

  it("answers an unknown job on the event stream as the worker does", async () => {
    const { attic, nas } = await fakes();
    const { base } = await start(config(attic, nas));
    expect(await events(base, "nope")).toEqual([{ stage: "failed", error: "unknown job", report: null }]);
  });

  it("refuses a request with no model file before accepting it", async () => {
    const { attic, nas } = await fakes();
    const { base } = await start(config(attic, nas));
    const r = await fetch(`${base}/slice`, {
      method: "POST",
      body: `--b\r\nContent-Disposition: form-data; name="plate"\r\n\r\n1\r\n--b--\r\n`,
      headers: { "content-type": "multipart/form-data; boundary=b" },
    });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ message: "Model file is required for slicing" });
    expect(hasModelFile(multipart().body, multipart().type)).toBe(true);
  });

  it("relays profile GETs to the first up worker and refuses profile writes", async () => {
    const { attic, nas } = await fakes();
    attic.health = null;
    nas.profiles.set("filaments/pla-basic", { name: "pla-basic", from: "nas" });
    const { base } = await start(config(attic, nas));
    const one = await fetch(`${base}/profiles/filaments/pla-basic`);
    expect(await one.json()).toEqual({ name: "pla-basic", from: "nas" });
    expect(await (await fetch(`${base}/profiles/filaments`)).json()).toEqual(["pla-basic"]);
    const post = await fetch(`${base}/profiles/filaments`, { method: "POST", body: "x" });
    expect(post.status).toBe(405);
    expect((await fetch(`${base}/profiles/filaments/pla-basic`, { method: "DELETE" })).status).toBe(405);
    expect(attic.profileWrites + nas.profileWrites).toBe(0);
  });

  it("reports /health.orcaVersion only when every up worker agrees", async () => {
    const { attic, nas } = await fakes();
    const { base, app } = await start(config(attic, nas, { expectedOrcaVersion: null }));
    const health = async () => (await (await fetch(`${base}/health`)).json()) as Ev;
    // Today's image: neither reports a version → null (the gateway logs "undetermined", as now).
    expect(await health()).toMatchObject({ ok: true, orcaVersion: null });
    attic.health = { ok: true, orcaVersion: "2.4.1" };
    nas.health = { ok: true, orcaVersion: "2.4.1" };
    await app.pool.pollAll();
    expect((await health()).orcaVersion).toBe("2.4.1");
    nas.health = { ok: true, orcaVersion: "2.4.2" };
    await app.pool.pollAll();
    expect((await health()).orcaVersion).toBeNull();
    attic.health = null;
    nas.health = null;
    await app.pool.pollAll();
    await app.pool.pollAll(); // down at the second failed poll
    expect(await health()).toMatchObject({ ok: false, orcaVersion: null });
    expect(((await health()).workers as Ev[]).map((w) => w.name)).toEqual(["attic", "nas"]);
  });
});

describe("review fixes", () => {
  it("fix 1: a cancel answers the caller at once but holds the worker's slot until its Orca ends (no DELETE mid-slice)", async () => {
    const { attic, nas } = await fakes();
    const gate = deferred();
    attic.plans.push({ gate: gate.promise });
    const { base, app } = await start(config(attic, nas));
    const id = await submit(base);
    await until(() => app.store.getJob(id)?.workerJobId != null);
    expect((await fetch(`${base}/slice/${id}`, { method: "DELETE" })).status).toBe(204);
    expect((await fetch(`${base}/slice/${id}`)).status).toBe(404);
    expect(await events(base, id)).toEqual([{ stage: "failed", error: "unknown job", report: null }]);
    await new Promise((r) => setTimeout(r, 100));
    expect(attic.deletes).toEqual([]);
    expect(attic.orcaRunning).toBe(1);
    expect(app.pool.get("attic")!.inFlight).toBe(1);
    // Meanwhile the next job goes to the NAS: the attic is still busy.
    const b = await submit(base);
    await events(base, b);
    expect((await result(base, b)).body).toBe("sliced-by-nas");
    gate.resolve();
    await until(() => app.pool.get("attic")!.inFlight === 0);
    expect(attic.orcaRunning).toBe(0);
    expect(app.store.getJob(id)).toBeNull();
    expect(fs.existsSync(app.store.jobDir(id))).toBe(false);
    const slices = (await (await fetch(`${base}/workers`)).json()).slices as Ev[];
    expect(slices.find((s) => s.job === id)?.outcome).toBe("cancelled");
  });

  it("fix 1: a cancel during the submit follows the worker's job once its id arrives", async () => {
    const { attic, nas } = await fakes();
    const gate = deferred();
    attic.plans.push({ gate: gate.promise });
    attic.postDelayMs = 150;
    const { base, app } = await start(config(attic, nas));
    const id = await submit(base);
    await until(() => attic.posts === 1);
    expect((await fetch(`${base}/slice/${id}`, { method: "DELETE" })).status).toBe(204);
    expect((await fetch(`${base}/slice/${id}`)).status).toBe(404);
    await until(() => app.store.getJob(id)?.workerJobId != null);
    await new Promise((r) => setTimeout(r, 100));
    expect(attic.deletes).toEqual([]);
    expect(app.pool.get("attic")!.inFlight).toBe(1);
    gate.resolve();
    await until(() => app.store.getJob(id) === null);
    expect(app.pool.get("attic")!.inFlight).toBe(0);
    expect(attic.orcaRunning).toBe(0);
  });

  it("fix 2: an attempt past the ceiling is given up: DELETE on the worker, dispatch failure, slot freed", async () => {
    const { attic, nas } = await fakes();
    attic.plans.push({ gate: new Promise(() => {}) }); // never ends
    const { base, app } = await start(config(attic, nas, { attemptCeilingMs: 300 }));
    const id = await submit(base);
    const t = terminals(await events(base, id));
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ stage: "failed", diagnostic: { component: "dispatch" } });
    expect(String(t[0].error)).toMatch(/ceiling/);
    assertNoWorkerNames(t, attic, nas);
    expect(attic.deletes).toEqual(["attic-1"]);
    expect(app.pool.get("attic")!.inFlight).toBe(0);
    expect(nas.posts).toBe(0);
  });

  it("fix 2: unfinished rows and bodies with no row are cleaned up eventually", async () => {
    const { attic, nas } = await fakes();
    const cfg = config(attic, nas);
    const { app } = await start(cfg);
    const old = Date.now() - (cfg.attemptCeilingMs + cfg.jobBudgetMs + cfg.jobTtlMs) - 1_000;
    app.store.createJob("stale", Buffer.from("x"), "multipart/form-data", old);
    app.store.createJob("fresh", Buffer.from("x"), "multipart/form-data", Date.now());
    const orphan = app.store.jobDir("orphan");
    fs.mkdirSync(orphan, { recursive: true });
    fs.utimesSync(orphan, new Date(old), new Date(old));
    app.dispatcher.reap();
    expect(app.store.getJob("stale")).toBeNull();
    expect(fs.existsSync(app.store.jobDir("stale"))).toBe(false);
    expect(app.store.getJob("fresh")).not.toBeNull();
    expect(fs.existsSync(orphan)).toBe(false);
  });

  it("fix 3: a worker goes down only at the second failed poll", async () => {
    const { attic, nas } = await fakes();
    const { app } = await start(config(attic, nas));
    const a = app.pool.get("attic")!;
    expect(a.up).toBe(true);
    attic.health = null;
    await app.pool.pollAll();
    expect(a.up).toBe(true);
    expect(a.reason).toMatch(/^1 failed poll/);
    await app.pool.pollAll();
    expect(a.up).toBe(false);
    attic.health = { ok: true };
    await app.pool.pollAll();
    expect(a.up).toBe(true);
  });

  it("takes a worker down after SLICER_HEALTH_FAILURES failed polls in a row", async () => {
    const { attic, nas } = await fakes();
    const { app } = await start(config(attic, nas, { healthFailures: 3 }));
    const a = app.pool.get("attic")!;
    attic.health = null;
    await app.pool.pollAll();
    await app.pool.pollAll();
    expect(a.up).toBe(true);
    expect(a.reason).toMatch(/^2 failed polls/);
    await app.pool.pollAll();
    expect(a.up).toBe(false);

    const { attic: b1, nas: b2 } = await fakes();
    const { app: eager } = await start(config(b1, b2, { healthFailures: 1 }));
    b1.health = null;
    await eager.pool.pollAll();
    expect(eager.pool.get("attic")!.up).toBe(false);
  });

  it("fix 3: profile relay moves past a hanging up worker to a down one, inside the budget", async () => {
    const { attic, nas } = await fakes();
    attic.hangProfiles = true; // up by health, but its profile answer never comes
    nas.health = null; // down by health, yet answering
    nas.profiles.set("filaments/pla-basic", { name: "pla-basic", from: "nas" });
    const { base, app } = await start(config(attic, nas));
    expect([app.pool.get("attic")!.up, app.pool.get("nas")!.up]).toEqual([true, false]);
    const t0 = Date.now();
    const r = await fetch(`${base}/profiles/filaments/pla-basic`);
    expect(Date.now() - t0).toBeLessThan(1_300);
    expect(await r.json()).toEqual({ name: "pla-basic", from: "nas" });
  });

  it("profile relay gives the one up worker most of the budget when the other is down", async () => {
    const { attic, nas } = await fakes();
    attic.health = null; // the attic PC switched off at night: down by health
    nas.profileDelayMs = 600; // a busy NAS, slower than an even split of the 1 s budget
    nas.profiles.set("filaments/pla-basic", { name: "pla-basic", from: "nas" });
    const { base, app } = await start(config(attic, nas));
    expect([app.pool.get("attic")!.up, app.pool.get("nas")!.up]).toEqual([false, true]);
    const r = await fetch(`${base}/profiles/filaments/pla-basic`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ name: "pla-basic", from: "nas" });
  });

  it("fix 4: close() resolves with a caller's event socket and a worker socket open", async () => {
    const { attic, nas } = await fakes();
    attic.plans.push({ gate: new Promise(() => {}) });
    const { base, app } = await start(config(attic, nas));
    const id = await submit(base);
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/slice/${id}/events`);
    ws.on("error", () => {});
    await new Promise((r) => ws.once("message", r));
    await until(() => (app.store.getJob(id)?.workerEventsSeen ?? 0) >= 2);
    const closed = await Promise.race([
      app.close().then(() => true),
      new Promise((r) => setTimeout(() => r(false), 1_000)),
    ]);
    expect(closed).toBe(true);
  });

  it("fix 5: a retry fails at once when no untried worker is up", async () => {
    const { attic, nas } = await fakes();
    nas.health = null;
    const infra = { component: "slicer", exitCode: 137, detail: "Killed" };
    attic.plans.push({ ending: { kind: "failed", error: "slicer failed (exit 137)", diagnostic: infra } });
    const { base } = await start(config(attic, nas)); // budget 10 s
    const t0 = Date.now();
    const id = await submit(base);
    const evs = await events(base, id);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(terminals(evs)).toEqual([{ stage: "failed", error: "slicer failed (exit 137)", diagnostic: infra, report: { warnings: [] } }]);
    expect(nas.posts).toBe(0);
  });

  it("fix 6: a re-attached attempt records its whole length, so the retry estimate is not too short", async () => {
    const { attic, nas } = await fakes();
    const gate = deferred();
    attic.plans.push({ gate: gate.promise });
    const dataDir = tmpDir();
    const first = await start(config(attic, nas, {}, dataDir));
    const id = await submit(first.base);
    await until(() => first.app.store.getJob(id)?.workerJobId != null);
    await new Promise((r) => setTimeout(r, 300));
    await first.close();
    const second = await start(config(attic, nas, {}, dataDir));
    gate.resolve();
    await events(second.base, id);
    expect(second.app.store.minSliceMs("attic")).toBeGreaterThanOrEqual(300);
  });
});

describe("limits", () => {
  it("refuses a new job at once with 503 while the waiting line is full, and takes one again once it drains", async () => {
    const { attic, nas } = await fakes();
    attic.health = null;
    nas.health = null;
    const { base, app } = await start(config(attic, nas, { maxWaiting: 2, busyRetryAfterS: 7 }));
    const a = await submit(base);
    const b = await submit(base);
    const { body, type } = multipart();
    const refused = await fetch(`${base}/slice`, { method: "POST", body: new Uint8Array(body), headers: { "content-type": type } });
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("7");
    expect(((await refused.json()) as { message: string }).message).toMatch(/slicer busy: 2 jobs already waiting.*limit 2/);
    const view = (await (await fetch(`${base}/workers`)).json()) as { waiting: number; limits: { maxWaiting: number } };
    expect(view.waiting).toBe(2);
    expect(view.limits.maxWaiting).toBe(2);
    nas.health = { ok: true };
    await app.pool.pollAll();
    await Promise.all([events(base, a), events(base, b)]);
    const c = await submit(base);
    expect(terminals(await events(base, c))[0].stage).toBe("done");
  });

  it("refuses an upload over the size limit with 413, declared or streamed, and keeps nothing of it", async () => {
    const { attic, nas } = await fakes();
    const { base, app } = await start(config(attic, nas, { maxUploadBytes: 1_000 }));
    const big = Buffer.concat([multipart().body, Buffer.alloc(2_000, 0x41)]);
    const type = multipart().type;
    const declared = await fetch(`${base}/slice`, { method: "POST", body: new Uint8Array(big), headers: { "content-type": type } });
    expect(declared.status).toBe(413);
    expect(((await declared.json()) as { message: string }).message).toBe("model upload is over the slicer's 1000 byte limit");
    const chunks = [big.subarray(0, 600), big.subarray(600)];
    const stream = new ReadableStream<Uint8Array>({
      pull(ctl) {
        const c = chunks.shift();
        if (c) ctl.enqueue(new Uint8Array(c));
        else ctl.close();
      },
    });
    const streamed = await fetch(`${base}/slice`, {
      method: "POST",
      body: stream,
      headers: { "content-type": type },
      duplex: "half",
    } as RequestInit);
    expect(streamed.status).toBe(413);
    expect(attic.posts + nas.posts).toBe(0);
    expect(app.store.nonTerminalJobs()).toHaveLength(0);
    expect(fs.readdirSync(path.join(app.store.jobDir("x"), ".."))).toEqual([]);
    // The refused uploads gave their places in the line back.
    const id = await submit(base);
    expect(terminals(await events(base, id))[0].stage).toBe("done");
  });

  it("drops a finished job's upload and keeps its result until the TTL", async () => {
    const { attic, nas } = await fakes();
    attic.plans.push({ ending: { kind: "failed", error: "slicer failed (exit 155): wipe tower", diagnostic: { component: "slicer" } } });
    const { base, app } = await start(config(attic, nas));
    const failed = await submit(base);
    await events(base, failed);
    const done = await submit(base);
    await events(base, done);
    expect((await result(base, done)).body).toBe("sliced-by-attic");
    for (const id of [failed, done]) expect(fs.existsSync(app.store.requestPath(id))).toBe(false);
    expect(fs.existsSync(app.store.resultPath(done))).toBe(true);
  });
});

describe("status page", () => {
  it("serves the page's three files with a strict policy, by name only, and nothing else there", async () => {
    const { attic, nas } = await fakes();
    const { base } = await start(config(attic, nas));
    const html = await fetch(`${base}/`);
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(html.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(await html.text()).toContain('<script src="/page/app.js" defer></script>');
    for (const f of ["style.css", "app.js"]) expect((await fetch(`${base}/page/${f}`)).status).toBe(200);
    for (const bad of ["/page/../src/server.ts", "/page/index.html", "/page/", "/index.html"])
      expect((await fetch(`${base}${bad}`)).status).toBe(404);
    expect((await fetch(`${base}/`, { method: "POST" })).status).toBe(404);
  });

  it("puts SLICER_PAGE_SUBTITLE under the page's title, escaped", async () => {
    const { attic, nas } = await fakes();
    const { base } = await start(config(attic, nas, { pageSubtitle: 'slicer-balancer · slicer:3000 <b>"x"</b>' }));
    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain('<p class="sub">slicer-balancer · slicer:3000 &lt;b&gt;&quot;x&quot;&lt;/b&gt;</p>');
    expect(html).not.toContain("{{subtitle}}");
  });

  it("/workers carries what the page draws: labels, settings, what is slicing and waiting, the last day", async () => {
    const { attic, nas } = await fakes();
    const gate = deferred();
    attic.plans.push({ gate: gate.promise });
    nas.health = { ok: false };
    const { base, app } = await start(config(attic, nas, { healthIntervalMs: 60_000 }));
    // One slice from two days ago and one from an hour ago: only the second is in the last day.
    for (const at of [Date.now() - 48 * 3600_000, Date.now() - 3600_000])
      app.store.recordSlice({ at, job: `old${at}`, worker: "nas", attempt: 1, queuedMs: 100, sliceMs: 41_600, bytesIn: 6e6, bytesOut: 9e6, outcome: "done" });
    const a = await submit(base);
    await until(() => attic.posts === 1);
    const b = await submit(base); // the attic is full and the NAS down: b waits
    type View = {
      at: string;
      limits: Record<string, number>;
      workers: { name: string; label: string }[];
      jobs: { id: string; state: string; worker: string | null; since: string }[];
      slices: unknown[];
      lastDay: { worker: string; sliceMs: number; outcome: string }[];
    };
    const view = (await (await fetch(`${base}/workers`)).json()) as View;
    expect(Math.abs(Date.parse(view.at) - Date.now())).toBeLessThan(5_000);
    expect(view.workers.map((w) => w.label)).toEqual(["Attic PC", "NAS"]);
    expect(view.limits).toMatchObject({ healthIntervalS: 60, attemptCeilingS: 60, maxWaiting: 10, cooldownS: 2 });
    expect(view.jobs.map((j) => [j.id, j.state, j.worker])).toEqual([
      [a, "slicing", "attic"],
      [b, "waiting", null],
    ]);
    expect(view.jobs.every((j) => Number.isFinite(Date.parse(j.since)))).toBe(true);
    expect(view.slices).toHaveLength(2);
    expect(view.lastDay).toEqual([{ at: expect.any(String), worker: "nas", sliceMs: 41_600, outcome: "done" }]);
    nas.health = { ok: true };
    await app.pool.pollAll();
    gate.resolve();
    await Promise.all([events(base, a), events(base, b)]);
    const after = (await (await fetch(`${base}/workers`)).json()) as View;
    expect(after.jobs).toEqual([]);
    expect(after.lastDay).toHaveLength(3);
  });

  it("reads the tunable settings from the environment, with their defaults", () => {
    const workers = { SLICER_WORKERS: "a", SLICER_WORKER_A_URL: "http://a:3000" };
    const d = loadConfig(workers);
    expect([d.profileBudgetMs, d.submitTimeoutMs, d.resultTimeoutMs, d.healthFailures, d.busyRetryAfterS, d.pageSubtitle]).toEqual([
      8_000, 30_000, 120_000, 2, 30, "slicer-balancer",
    ]);
    const c = loadConfig({
      ...workers,
      SLICER_PROFILE_BUDGET_S: "4.5",
      SLICER_SUBMIT_TIMEOUT_S: "90",
      SLICER_RESULT_TIMEOUT_S: "300",
      SLICER_HEALTH_FAILURES: "1",
      SLICER_BUSY_RETRY_AFTER_S: "5",
      SLICER_PAGE_SUBTITLE: " Shop slicers ",
    });
    expect([c.profileBudgetMs, c.submitTimeoutMs, c.resultTimeoutMs, c.healthFailures, c.busyRetryAfterS, c.pageSubtitle]).toEqual([
      4_500, 90_000, 300_000, 1, 5, "Shop slicers",
    ]);
    for (const key of ["SLICER_PROFILE_BUDGET_S", "SLICER_SUBMIT_TIMEOUT_S", "SLICER_RESULT_TIMEOUT_S", "SLICER_HEALTH_FAILURES"])
      expect(() => loadConfig({ ...workers, [key]: "0" })).toThrow(`${key} must be greater than 0`);
  });

  it("reads each worker's label from the environment, defaulting to its name", () => {
    const cfg = loadConfig({
      SLICER_WORKERS: "attic,nas",
      SLICER_WORKER_ATTIC_URL: "http://192.168.86.46:3100/",
      SLICER_WORKER_ATTIC_LABEL: "Attic PC",
      SLICER_WORKER_NAS_URL: "http://orca-slicer-nas:3000",
    });
    expect(cfg.workers.map((w) => [w.name, w.label, w.url])).toEqual([
      ["attic", "Attic PC", "http://192.168.86.46:3100"],
      ["nas", "nas", "http://orca-slicer-nas:3000"],
    ]);
  });
});
