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
import type { Config } from "./config";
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
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "slicer-dispatch-"));
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function config(attic: FakeWorker, nas: FakeWorker, over: Partial<Config> = {}, dataDir = tmpDir()): Config {
  return {
    port: 0,
    dataDir,
    workers: [
      { name: "attic", url: attic.url, capacity: 1 },
      { name: "nas", url: nas.url, capacity: Infinity },
    ],
    expectedOrcaVersion: "2.4.1",
    jobBudgetMs: 10_000,
    healthIntervalMs: 50,
    healthTimeoutMs: 300,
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

  it("answers 409 for a result before done and cancels on the worker with DELETE", async () => {
    const { attic, nas } = await fakes();
    const gate = deferred();
    attic.plans.push({ gate: gate.promise });
    const { base, app } = await start(config(attic, nas));
    const id = await submit(base);
    await until(() => attic.jobCount() === 1);
    expect((await result(base, id)).status).toBe(409);
    expect((await fetch(`${base}/slice/${id}`, { method: "DELETE" })).status).toBe(204);
    await until(() => attic.deletes.length === 1);
    expect(app.pool.get("attic")!.inFlight).toBe(0);
    expect((await fetch(`${base}/slice/${id}`)).status).toBe(404);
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
    expect(await health()).toMatchObject({ ok: false, orcaVersion: null });
    expect(((await health()).workers as Ev[]).map((w) => w.name)).toEqual(["attic", "nas"]);
  });
});
