import fs from "node:fs";
import { Router } from "express";
import { migrationStatus, type Db } from "../db/connection.js";

/**
 * GET /ops/health — the post-deploy check from the home-lab deploy contract
 * (padrao-deploy-apps.md §4). deploy/update.sh and the host orchestrator call it
 * after a restart and accept the release only on 200 with `commit` equal to the
 * commit they deployed.
 *
 * 200 only when every check passes, otherwise 503 — never 500: an exception
 * inside a check is that check's `ok: false`.
 */

export interface BuildInfo {
  commit: string | null;
  builtAt: string | null;
}

/**
 * Which build is running. Read once at boot: APP_COMMIT wins (Docker, CI), then
 * build-info.json written by deploy/update.sh after a successful build. Never
 * `git rev-parse` at runtime — the process runs as an unprivileged user in a
 * root-owned checkout (git refuses: dubious ownership), and the checkout can be
 * ahead of what was built and is actually running.
 */
export function readBuildInfo(file: string, env: NodeJS.ProcessEnv = process.env): BuildInfo {
  let fromFile: Partial<BuildInfo> = {};
  try {
    fromFile = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    /* no build-info.json: a dev checkout, or a build not made by update.sh */
  }
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  return {
    commit: str(env.APP_COMMIT) ?? str(fromFile.commit),
    builtAt: str(fromFile.builtAt),
  };
}

export interface HealthOptions {
  build: BuildInfo;
  /** Where photos are written; must exist and be writable. */
  uploadsDir: string;
  startedAt?: Date;
}

type Check = { ok: boolean } & Record<string, unknown>;

function run(check: () => Record<string, unknown>): Check {
  try {
    return { ok: true, ...check() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function opsHealthRouter(db: Db, opts: HealthOptions): Router {
  const startedAt = opts.startedAt ?? new Date();
  const router = Router();

  router.get("/ops/health", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    let checks: Record<string, Check>;
    try {
      checks = {
        // A real query against a domain table: the file opened and the schema exists.
        db: run(() => {
          const t0 = process.hrtime.bigint();
          db.prepare("SELECT COUNT(*) AS n FROM coffees").get();
          const ms = Number(process.hrtime.bigint() - t0) / 1e6;
          return { latencyMs: Math.round(ms * 100) / 100 };
        }),
        migrations: run(() => {
          const s = migrationStatus(db);
          if (s.applied !== s.total) throw new Error(`${s.applied} of ${s.total} applied`);
          return s;
        }),
        uploads: run(() => {
          fs.accessSync(opts.uploadsDir, fs.constants.W_OK);
          if (!fs.statSync(opts.uploadsDir).isDirectory()) throw new Error("not a directory");
          return {};
        }),
      };
    } catch (err) {
      checks = { internal: { ok: false, error: String(err) } };
    }
    const ok = Object.values(checks).every((c) => c.ok);
    res.status(ok ? 200 : 503).json({
      status: ok ? "ok" : "error",
      app: "coffeelog",
      commit: opts.build.commit,
      builtAt: opts.build.builtAt,
      startedAt: startedAt.toISOString(),
      uptimeSec: Math.round((Date.now() - startedAt.getTime()) / 1000),
      checks,
    });
  });

  return router;
}
