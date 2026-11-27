import { existsSync } from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import fastifyJwt from "@fastify/jwt";
import { authModule, verifyAdminRequest } from "./modules/auth/index.ts";
import { contentsModule, ContentsRepository, ContentsService } from "./modules/contents/index.ts";
import type { ContentStorage } from "./modules/contents/index.ts";
import { devicesModule, type DevicesService } from "./modules/devices/index.ts";
import { resolveDevicesService } from "./composition.ts";
import { playlistsModule, PlaylistsRepository, PlaylistsService } from "./modules/playlists/index.ts";
import { presenceModule, PresenceService } from "./modules/presence/index.ts";
import type { Config } from "./platform/config.ts";
import { AppError } from "./platform/errors.ts";
import type { EventBus } from "./platform/events.ts";
import type { Db } from "./platform/supabase.ts";

export interface BuildAppOptions {
  config: Config;
  db: Db | null;
  events: EventBus;
  devicesService?: DevicesService | null;
  contentsService?: ContentsService | null;
  playlistsService?: PlaylistsService | null;
  presenceService?: PresenceService | null;
  storage?: ContentStorage | null;
}

export async function buildApp(opts: BuildAppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: true, trustProxy: true });
  await app.register(websocket);
  if (opts.config.JWT_SECRET) {
    await app.register(fastifyJwt, { secret: opts.config.JWT_SECRET });
  }

  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({ message: error.message });
    }
    const err = error as any;
    if (err?.name === "ZodError") {
      return reply.status(400).send({ message: "Data tidak valid", issues: err.issues });
    }
    if (err?.statusCode === 401 || err?.code === "FST_JWT_NO_AUTHORIZATION_IN_HEADER" || err?.code === "FST_JWT_AUTHORIZATION_TOKEN_INVALID" || err?.code === "FST_JWT_AUTHORIZATION_TOKEN_EXPIRED") {
      return reply.status(401).send({ message: "Token tidak valid atau kedaluwarsa" });
    }
    const message = error instanceof Error ? error.message : "Terjadi kesalahan";
    return reply.status(500).send({ message });
  });

  app.addHook("onRequest", async (request, reply) => {
    const url = request.raw.url ?? "";
    if (!url.startsWith("/api/")) return;
    if (url === "/api/auth/login") return;
    if (!opts.config.JWT_SECRET) return; // auth not configured (e.g. legacy contexts)
    await verifyAdminRequest(request, reply);
  });

  app.get("/health", async () => ({ status: "ok" }));

  const devicesService = resolveDevicesService(opts);

  const contentsService =
    opts.contentsService !== undefined
      ? opts.contentsService
      : opts.db
        ? new ContentsService(new ContentsRepository(opts.db))
        : null;

  const playlistsService =
    opts.playlistsService !== undefined
      ? opts.playlistsService
      : opts.db && devicesService && contentsService
        ? new PlaylistsService(new PlaylistsRepository(opts.db), devicesService, contentsService)
        : null;

  const presenceService =
    opts.presenceService !== undefined
      ? opts.presenceService
      : devicesService || opts.db
        ? new PresenceService({
            verifyAdminToken: (token) => app.jwt.verify(token),
            reportFailure: (err, deviceId, status) => app.log.error({ err, deviceId, status }, "Gagal menyimpan Presence"),
          }, opts.db, devicesService, contentsService, playlistsService)
        : null;

  if (contentsService && typeof (contentsService as any).setDeleteIntegrity === "function") {
    (contentsService as any).setDeleteIntegrity({
      isReferencedInPlaylist: async (contentId: string) => {
        if (playlistsService && typeof (playlistsService as any).isContentReferenced === "function") {
          return (playlistsService as any).isContentReferenced(contentId);
        }
        return false;
      },
      releasePushedContent: async (contentId: string) => {
        const pushedDevices =
          devicesService && typeof (devicesService as any).listPushedByContent === "function"
            ? await (devicesService as any).listPushedByContent(contentId)
            : [];
        const affectedIds: string[] = [];
        for (const device of pushedDevices ?? []) {
          if (devicesService && typeof (devicesService as any).setActiveContent === "function") {
            await (devicesService as any).setActiveContent(device.id, null);
          }
          affectedIds.push(device.id);
        }
        return affectedIds;
      },
      notifyDevices: async (deviceIds: string[]) => {
        if (!presenceService || typeof (presenceService as any).sendSync !== "function") return;
        await Promise.all(deviceIds.map((id) => (presenceService as any).sendSync(id)));
      },
    });
  }

  await app.register(authModule, { prefix: "/api", config: opts.config });
  await app.register(devicesModule, {
    prefix: "/api",
    db: opts.db,
    service: devicesService ?? undefined,
    contentsService,
    presenceService,
  });
  await app.register(contentsModule, {
    prefix: "/api",
    db: opts.db,
    service: contentsService ?? undefined,
    storage: opts.storage ?? undefined,
    bucket: opts.config.SUPABASE_STORAGE_BUCKET ?? "contents",
    playlistsService,
    devicesService,
    presenceService,
  });
  await app.register(playlistsModule, {
    prefix: "/api",
    db: opts.db,
    devicesService,
    contentsService,
    service: playlistsService ?? undefined,
    presenceService,
  });

  await app.register(presenceModule, {
    db: opts.db,
    events: opts.events,
    devicesService,
    contentsService,
    playlistsService,
    service: presenceService ?? undefined,
  });

  if (opts.config.WEB_DIST_DIR) {
    const webDistDir = path.resolve(opts.config.WEB_DIST_DIR);
    if (!existsSync(path.join(webDistDir, "index.html"))) {
      app.log.warn({ webDistDir }, "WEB_DIST_DIR tidak memiliki index.html; static serving dinonaktifkan");
    } else {
      await app.register(fastifyStatic, {
        root: webDistDir,
        prefix: "/",
        wildcard: false,
      });

      app.setNotFoundHandler((request, reply) => {
        const pathname = (request.raw.url ?? "/").split("?")[0] ?? "/";
        const isGetOrHead = request.method === "GET" || request.method === "HEAD";
        const isReservedPath =
          pathname === "/api" ||
          pathname.startsWith("/api/") ||
          pathname === "/ws" ||
          pathname.startsWith("/ws/") ||
          pathname === "/health" ||
          pathname.startsWith("/assets/") ||
          path.posix.extname(pathname) !== "";

        if (!isGetOrHead || isReservedPath) {
          return reply.status(404).send({ message: "Route tidak ditemukan" });
        }
        return reply.sendFile("index.html");
      });
    }
  }

  return app;
}
