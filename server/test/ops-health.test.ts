import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { createDb } from "../src/db/connection.js";
import { buildApp } from "../src/app.js";
import { readBuildInfo } from "../src/ops/health.js";

const SHA = "3d4a2c8e5f60718293a4b5c6d7e8f90123456789";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "coffeelog-health-"));
}

/** An app whose build info comes from a real build-info.json, as at boot. */
function appWithBuildInfo() {
  const dir = tmpDir();
  const file = path.join(dir, "build-info.json");
  fs.writeFileSync(file, JSON.stringify({ commit: SHA, builtAt: "2026-12-02T18:00:00Z" }));
  const uploadsDir = path.join(dir, "uploads");
  fs.mkdirSync(uploadsDir);
  const db = createDb(":memory:");
  const app = buildApp(db, { uploadsDir, buildInfo: readBuildInfo(file, {}) });
  return { db, app, uploadsDir };
}

describe("GET /ops/health", () => {
  it("answers 200 with the commit from build-info.json when every check passes", async () => {
    const { app } = appWithBuildInfo();
    const res = await request(app).get("/ops/health");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toMatchObject({
      status: "ok",
      app: "coffeelog",
      commit: SHA,
      builtAt: "2026-12-02T18:00:00Z",
      checks: {
        db: { ok: true },
        migrations: { ok: true, applied: 1, total: 1 },
        uploads: { ok: true },
      },
    });
    expect(typeof res.body.checks.db.latencyMs).toBe("number");
    expect(new Date(res.body.startedAt).toString()).not.toBe("Invalid Date");
    expect(res.body.uptimeSec).toBeGreaterThanOrEqual(0);
  });

  it("answers 503, not 500, when the database check fails", async () => {
    const { app, db } = appWithBuildInfo();
    db.close();
    const res = await request(app).get("/ops/health");
    expect(res.status).toBe(503);
    expect(res.body.status).toBe("error");
    expect(res.body.commit).toBe(SHA);
    expect(res.body.checks.db.ok).toBe(false);
    expect(res.body.checks.db.error).toBeTruthy();
    expect(res.body.checks.uploads.ok).toBe(true);
  });

  it("answers 503 when a one-shot migration is missing", async () => {
    const { app, db } = appWithBuildInfo();
    db.exec("DELETE FROM applied_migrations");
    const res = await request(app).get("/ops/health");
    expect(res.status).toBe(503);
    expect(res.body.checks.migrations).toMatchObject({ ok: false });
    expect(res.body.checks.db.ok).toBe(true);
  });

  it("answers 503 when the uploads directory is gone", async () => {
    const { app, uploadsDir } = appWithBuildInfo();
    fs.rmSync(uploadsDir, { recursive: true });
    const res = await request(app).get("/ops/health");
    expect(res.status).toBe(503);
    expect(res.body.checks.uploads.ok).toBe(false);
  });

  it("keeps the legacy /api/health", async () => {
    const { app } = appWithBuildInfo();
    expect((await request(app).get("/api/health")).status).toBe(200);
  });
});

describe("readBuildInfo", () => {
  it("prefers APP_COMMIT over build-info.json", () => {
    const file = path.join(tmpDir(), "build-info.json");
    fs.writeFileSync(file, JSON.stringify({ commit: SHA, builtAt: "x" }));
    expect(readBuildInfo(file, { APP_COMMIT: "abc123" }).commit).toBe("abc123");
  });

  it("reports null commit and builtAt without a file or env", () => {
    expect(readBuildInfo(path.join(tmpDir(), "missing.json"), {})).toEqual({
      commit: null,
      builtAt: null,
    });
  });
});
