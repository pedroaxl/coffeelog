import { describe, it, expect } from "vitest";
import request from "supertest";
import { testApp } from "./helpers.js";

describe("GET /ops/health", () => {
  it("reports ok when the database answers", async () => {
    const { app } = testApp();
    const res = await request(app).get("/ops/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.checks.db.status).toBe("ok");
  });

  it("returns 503 when the database is unavailable", async () => {
    const { app, db } = testApp();
    db.close();
    const res = await request(app).get("/ops/health");
    expect(res.status).toBe(503);
    expect(res.body.status).toBe("error");
    expect(res.body.checks.db.status).toBe("error");
  });
});
