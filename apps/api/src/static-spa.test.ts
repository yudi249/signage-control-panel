import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { createEventBus } from "./platform/events.ts";

const tempDirs: string[] = [];

function createDistFixture(withIndexHtml = true): string {
  const dir = mkdtempSync(path.join(tmpdir(), "signage-web-dist-"));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, "assets"), { recursive: true });
  writeFileSync(path.join(dir, "assets", "app.js"), "console.log('signage');\n", "utf8");
  if (withIndexHtml) {
    writeFileSync(path.join(dir, "index.html"), "<!doctype html><html><body>SPA Root</body></html>\n", "utf8");
  }
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("static serving dan SPA fallback", () => {
  it("menyajikan aset statis dan fallback SPA saat WEB_DIST_DIR aktif", async () => {
    const distDir = createDistFixture(true);
    const app = await buildApp({
      config: {
        HOST: "127.0.0.1",
        PORT: 0,
        SUPABASE_STORAGE_BUCKET: "contents",
        WEB_DIST_DIR: distDir,
      },
      db: null,
      events: createEventBus(),
    });

    try {
      const rootRes = await app.inject({ method: "GET", url: "/" });
      expect(rootRes.statusCode).toBe(200);
      expect(rootRes.headers["content-type"]).toContain("text/html");
      expect(rootRes.body).toContain("SPA Root");

      const assetRes = await app.inject({ method: "GET", url: "/assets/app.js" });
      expect(assetRes.statusCode).toBe(200);
      expect(assetRes.body).toContain("console.log('signage');");

      const devicesRes = await app.inject({ method: "GET", url: "/devices" });
      expect(devicesRes.statusCode).toBe(200);
      expect(devicesRes.body).toContain("SPA Root");

      const deviceClientRes = await app.inject({
        method: "GET",
        url: "/device/11111111-1111-4111-8111-111111111111",
      });
      expect(deviceClientRes.statusCode).toBe(200);
      expect(deviceClientRes.body).toContain("SPA Root");

      const missingApiRes = await app.inject({ method: "GET", url: "/api/does-not-exist" });
      expect(missingApiRes.statusCode).toBe(404);
      expect(missingApiRes.json()).toEqual({ message: "Route tidak ditemukan" });

      const missingAssetRes = await app.inject({ method: "GET", url: "/assets/missing.js" });
      expect(missingAssetRes.statusCode).toBe(404);
      expect(missingAssetRes.json()).toEqual({ message: "Route tidak ditemukan" });

      const postDevicesRes = await app.inject({ method: "POST", url: "/devices" });
      expect(postDevicesRes.statusCode).toBe(404);
      expect(postDevicesRes.json()).toEqual({ message: "Route tidak ditemukan" });

      const healthRes = await app.inject({ method: "GET", url: "/health" });
      expect(healthRes.statusCode).toBe(200);
      expect(healthRes.json()).toEqual({ status: "ok" });
    } finally {
      await app.close();
    }
  });

  it("tidak mengaktifkan static serving jika WEB_DIST_DIR tidak disetel", async () => {
    const app = await buildApp({
      config: {
        HOST: "127.0.0.1",
        PORT: 0,
        SUPABASE_STORAGE_BUCKET: "contents",
      },
      db: null,
      events: createEventBus(),
    });

    try {
      const res = await app.inject({ method: "GET", url: "/devices" });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("menonaktifkan static serving dengan aman jika index.html tidak ada", async () => {
    const distDir = createDistFixture(false);
    const app = await buildApp({
      config: {
        HOST: "127.0.0.1",
        PORT: 0,
        SUPABASE_STORAGE_BUCKET: "contents",
        WEB_DIST_DIR: distDir,
      },
      db: null,
      events: createEventBus(),
    });

    try {
      const res = await app.inject({ method: "GET", url: "/devices" });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
