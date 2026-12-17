import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import { nanoid } from "nanoid";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "socket.io";
import {
    addOrderPayment,
    createOrder,
    deleteAllOrders,
    deleteOrderById,
    deleteOrdersOlderThan,
    deleteWaiter,
    exportAllData,
    getMenu,
    getOrderById,
    getRestaurantName,
    getSetting,
    getWaiterByName,
    initializeDatabase,
    listOrders,
    listOrdersByDate,
    listOrdersForKitchen,
    listWaiters,
    markOrderDispatched,
    restoreData,
    setSetting,
    setWaiterActive,
    syncMenuForBranch,
    updateOrderKitchenStatus,
    updateOrderWithItems,
    upsertWaiter,
    vacuumDatabase,
} from "./database.js";
import { printKitchenTicket } from "./printer.js";
import { publishTunnelUrlToRegistry } from "./tunnelRegistry.js";
import {
    calculateOrderTotal,
    defaultTableForServiceType,
    detectDuplicateOrders,
    getBranchMenuLabel,
    getCashClose,
    getDateKey,
    getStats,
    summarizePromoMonth,
    getStatsSummary,
    isPickupServiceType,
    normalizeOrderExpenses,
    normalizeServiceType,
    preserveWeightFromCurrentOrder,
    summarizeItems,
} from "./utils.js";

dotenv.config({
  path: fileURLToPath(new URL("../.env", import.meta.url)),
});

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: "*",
  },
});

const TUNNEL_TARGET_URL = "http://localhost:4000";
const TUNNEL_PUBLIC_URL_PATTERN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const FIXED_PUBLIC_URL = `${process.env.BARRIL_PUBLIC_URL ?? ""}`.trim().replace(/\/+$/, "");
const CLOUDFLARE_TUNNEL_TOKEN = `${process.env.CLOUDFLARE_TUNNEL_TOKEN ?? ""}`.trim();
const BRANCH_SITE_ID = `${process.env.BARRIL_BRANCH_SITE_ID ?? ""}`.trim();
const AUTO_START_TUNNEL = `${process.env.BARRIL_AUTO_START_TUNNEL ?? "0"}`.trim() !== "0";
const TUNNEL_AUTO_START_DELAY_MS = Number(process.env.BARRIL_TUNNEL_START_DELAY_MS ?? 4000);
const BRANCH_SITE_ID_LIST = ["portoviejo", "chone"];
const VALID_BRANCH_SITE_IDS = new Set(BRANCH_SITE_ID_LIST);

function allBranchSitesHaveOwnerUrl(ownerDashboardUrls = {}) {
  return BRANCH_SITE_ID_LIST.every((siteId) => ownerDashboardUrls[siteId]);
}
let tunnelStopRequested = false;
let tunnelProcess = null;
let tunnelUrlWaiters = [];
const tunnelState = {
  status: "stopped",
  publicUrl: "",
  error: "",
  startedAt: null,
};

app.use(cors());
app.use(express.json({ limit: "4mb" }));

function getTunnelStatus() {
  return {
    ...tunnelState,
    pid: tunnelProcess?.pid ?? null,
    mode: CLOUDFLARE_TUNNEL_TOKEN
      ? "named"
      : FIXED_PUBLIC_URL
        ? "fixed-url"
        : "quick",
    fixedPublicUrl: FIXED_PUBLIC_URL || null,
  };
}

function notifyTunnelWaiters(error = null) {
  const waiters = tunnelUrlWaiters;
  tunnelUrlWaiters = [];
  waiters.forEach(({ resolve, reject }) => {
    if (error) {
      reject(error);
      return;
    }
    resolve(getTunnelStatus());
  });
}

async function syncTunnelUrlToRegistry(siteId, publicUrl) {
  if (!siteId || !publicUrl || !isTunnelRegistryConfigured()) return;
  publishTunnelUrlToRegistry(siteId, publicUrl).catch((error) => {
    // eslint-disable-next-line no-console
    console.error("Tunnel registry update failed", error);
  });
}

async function registerTunnelUrl(publicUrl) {
  tunnelState.status = "running";
  tunnelState.publicUrl = publicUrl;
  tunnelState.error = "";
  await setSetting("publicApiUrl", publicUrl);
  const branchSiteId = await resolveBranchSiteId();
  if (branchSiteId) {
    await setSetting(`sitePublicUrl_${branchSiteId}`, publicUrl);
    await updateOwnerDashboardUrlForSite(branchSiteId, publicUrl);
    await syncTunnelUrlToRegistry(branchSiteId, publicUrl);
  }
  io.emit("tunnel:updated", getTunnelStatus());
  notifyTunnelWaiters();
}

async function resolveBranchSiteId() {
  const stored = `${(await getSetting("branchSiteId")) ?? ""}`.trim();
  if (VALID_BRANCH_SITE_IDS.has(stored)) return stored;
  await setSetting("branchSiteId", "chone");
  return "chone";
}

async function updateOwnerDashboardUrlForSite(siteId, publicUrl) {
  if (!VALID_BRANCH_SITE_IDS.has(siteId) || !publicUrl) return;

  const raw = `${(await getSetting("ownerDashboardUrls")) ?? ""}`.trim();
  let map = {};
  if (raw) {
    try {
      map = JSON.parse(raw);
    } catch {
      map = {};
    }
  }

  map[siteId] = publicUrl;
  await setSetting("ownerDashboardUrls", JSON.stringify(map));
}

async function readOwnerDashboardUrls() {
  const raw = `${(await getSetting("ownerDashboardUrls")) ?? ""}`.trim();
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        ([siteId, value]) =>
          VALID_BRANCH_SITE_IDS.has(siteId) &&
          typeof value === "string" &&
          value.trim(),
      ).map(([siteId, value]) => [siteId, value.trim().replace(/\/+$/, "")]),
    );
  } catch {
    return {};
  }
}

function buildFreeMasterPublicDashboardUrl() {
  const url = new URL("https://jhostinsantana.github.io/Barril/");
  url.searchParams.set("multi", "1");
  return url.toString();
}

function isTunnelRegistryConfigured() {
  return Boolean(
    `${process.env.GITHUB_TUNNEL_GIST_ID ?? ""}`.trim() &&
      `${process.env.GITHUB_TUNNEL_GIST_TOKEN ?? ""}`.trim(),
  );
}

function buildPermanentMasterDashboardUrl(siteUrls = {}) {
  if (isTunnelRegistryConfigured()) {
    return buildFreeMasterPublicDashboardUrl();
  }

  const url = new URL("https://jhostinsantana.github.io/Barril/");
  url.searchParams.set("multi", "1");

  for (const siteId of VALID_BRANCH_SITE_IDS) {
    const apiUrl = `${siteUrls[siteId] ?? ""}`.trim().replace(/\/+$/, "");
    if (apiUrl) {
      url.searchParams.set(`api_${siteId}`, apiUrl);
    }
  }

  return url.toString();
}

async function bootstrapBranchSiteId() {
  return resolveBranchSiteId();
}

async function bootstrapPublicAccess() {
  if (FIXED_PUBLIC_URL) {
    await setSetting("publicApiUrl", FIXED_PUBLIC_URL);
    tunnelState.publicUrl = FIXED_PUBLIC_URL;
    const branchSiteId = await resolveBranchSiteId();
    if (branchSiteId) {
      await updateOwnerDashboardUrlForSite(branchSiteId, FIXED_PUBLIC_URL);
    }
  } else {
    const persistedPublicUrl = `${(await getSetting("publicApiUrl")) ?? ""}`.trim();
    if (persistedPublicUrl) {
      tunnelState.publicUrl = persistedPublicUrl;
      const branchSiteId = await resolveBranchSiteId();
      if (branchSiteId) {
        await syncTunnelUrlToRegistry(branchSiteId, persistedPublicUrl);
      }
    }
  }

  if (!AUTO_START_TUNNEL) return;

  setTimeout(() => {
    if (tunnelStopRequested) return;
    startTunnel().catch((error) => {
      // eslint-disable-next-line no-console
      console.error("Tunnel auto-start failed", error);
    });
  }, Number.isFinite(TUNNEL_AUTO_START_DELAY_MS) ? TUNNEL_AUTO_START_DELAY_MS : 4000);
}

function waitForTunnelUrl(timeoutMs = 60000) {
  if (tunnelState.publicUrl) {
    return Promise.resolve(getTunnelStatus());
  }

  return new Promise((resolve, reject) => {
    const waiter = {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    };
    const timer = setTimeout(() => {
      tunnelUrlWaiters = tunnelUrlWaiters.filter((item) => item !== waiter);
      reject(new Error("No se pudo obtener la URL publica del tunel a tiempo."));
    }, timeoutMs);

    tunnelUrlWaiters.push(waiter);
  });
}

function processTunnelOutput(chunk) {
  const text = chunk.toString();
  const publicUrl = text.match(TUNNEL_PUBLIC_URL_PATTERN)?.[0];
  if (!publicUrl || publicUrl === tunnelState.publicUrl) return;

  registerTunnelUrl(publicUrl).catch((error) => {
    tunnelState.error = error.message;
    notifyTunnelWaiters(error);
  });
}

async function startTunnel() {
  if (tunnelProcess && tunnelState.status !== "stopped") {
    return waitForTunnelUrl();
  }

  tunnelStopRequested = false;
  tunnelState.status = "starting";
  tunnelState.publicUrl = FIXED_PUBLIC_URL || tunnelState.publicUrl || "";
  tunnelState.error = "";
  tunnelState.startedAt = new Date().toISOString();

  if (CLOUDFLARE_TUNNEL_TOKEN) {
    tunnelProcess = spawn(
      "npx",
      ["--yes", "cloudflared", "tunnel", "run", "--token", CLOUDFLARE_TUNNEL_TOKEN],
      {
        shell: true,
        windowsHide: true,
        env: process.env,
      },
    );
  } else {
    tunnelProcess = spawn(
      "npx",
      ["--yes", "cloudflared", "tunnel", "--url", TUNNEL_TARGET_URL],
      {
        shell: true,
        windowsHide: true,
        env: process.env,
      },
    );
  }

  tunnelProcess.stdout?.on("data", processTunnelOutput);
  tunnelProcess.stderr?.on("data", processTunnelOutput);
  tunnelProcess.on("error", (error) => {
    tunnelState.status = "error";
    tunnelState.error = error.message;
    tunnelProcess = null;
    io.emit("tunnel:updated", getTunnelStatus());
    notifyTunnelWaiters(error);
  });
  tunnelProcess.on("exit", (code) => {
    const shouldRestart =
      AUTO_START_TUNNEL &&
      !tunnelStopRequested &&
      tunnelState.status !== "stopped";

    if (tunnelState.status !== "stopped") {
      tunnelState.status = code === 0 ? "stopped" : "error";
      tunnelState.error =
        code === 0 ? "" : `El tunel se cerro con codigo ${code ?? "desconocido"}.`;
    }
    tunnelProcess = null;
    io.emit("tunnel:updated", getTunnelStatus());
    if (!tunnelState.publicUrl && tunnelState.status === "error") {
      notifyTunnelWaiters(new Error(tunnelState.error));
    }

    if (shouldRestart && code !== 0) {
      setTimeout(() => {
        startTunnel().catch((error) => {
          // eslint-disable-next-line no-console
          console.error("Tunnel restart failed", error);
        });
      }, 5000);
    }
  });

  io.emit("tunnel:updated", getTunnelStatus());

  if (FIXED_PUBLIC_URL) {
    await registerTunnelUrl(FIXED_PUBLIC_URL);
    return getTunnelStatus();
  }

  return waitForTunnelUrl();
}

function stopTunnelProcess() {
  tunnelStopRequested = true;
  if (!tunnelProcess?.pid) {
    tunnelState.status = "stopped";
    tunnelState.publicUrl = "";
    tunnelState.error = "";
    tunnelState.startedAt = null;
    return Promise.resolve(getTunnelStatus());
  }

  const pid = tunnelProcess.pid;
  tunnelState.status = "stopped";
  tunnelState.publicUrl = "";
  tunnelState.error = "";
  tunnelState.startedAt = null;

  return new Promise((resolve) => {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
      });
      killer.on("close", () => resolve(getTunnelStatus()));
      killer.on("error", () => resolve(getTunnelStatus()));
      return;
    }

    tunnelProcess.kill("SIGTERM");
    resolve(getTunnelStatus());
  });
}

function getBogotaDayBounds(isoDate = new Date().toISOString()) {
  const key = getDateKey(isoDate);
  const [year, month, day] = `${key ?? ""}`.split("-").map(Number);
  if (!year || !month || !day) return { key: key ?? "", from: "", to: "" };
  return {
    key,
    from: new Date(Date.UTC(year, month - 1, day, 5, 0, 0, 0)).toISOString(),
    to: new Date(Date.UTC(year, month - 1, day + 1, 4, 59, 59, 999)).toISOString(),
  };
}

async function buildRecentHistoryGrouped(days = 7) {
  const list = [];
  const today = getBogotaDayBounds();
  const [year, month, day] = today.key.split("-").map(Number);
  if (!year || !month || !day) return list;

  for (let index = 0; index < days; index += 1) {
    const date = new Date(Date.UTC(year, month - 1, day - index, 17, 0, 0));
    const iso = getDateKey(date.toISOString());
    if (!iso) continue;

    try {
      const orders = await listOrdersByDate(iso);
      list.push({ date: iso, orders });
    } catch {
      list.push({ date: iso, orders: [] });
    }
  }

  return list;
}

function getSnapshotJornadaCutoff(cashSession) {
  const startedAt =
    typeof cashSession?.jornadaStartedAt === "string" ? cashSession.jornadaStartedAt : "";
  const closedAt = (Array.isArray(cashSession?.closingHistory) ? cashSession.closingHistory : [])
    .reduce((latest, entry) => {
      if (!entry?.adminConfirmed || !entry?.closedAt) return latest;
      return !latest || entry.closedAt > latest ? entry.closedAt : latest;
    }, "");
  if (startedAt && closedAt) return startedAt > closedAt ? startedAt : closedAt;
  return startedAt || closedAt || "";
}

function isOrderInJornada(order, cutoff, pending) {
  if (!cutoff) return true;
  const movementAt = pending
    ? order?.createdAt ?? order?.paidAt
    : order?.paidAt ?? order?.createdAt;
  return Boolean(movementAt) && movementAt > cutoff;
}

async function buildDashboardSnapshot() {
  const [menu, orders, restaurantName, cashSession, historyGrouped] =
    await Promise.all([
    getMenu(),
    listOrders(),
    getRestaurantName(),
    getSetting("cashSession"),
    buildRecentHistoryGrouped(7),
  ]);

  const today = getBogotaDayBounds();
  const todayKey = today.key;
  const todayStart = today.from;
  const todayEnd = today.to;
  const parsedCashSession = parseDashboardCashSession(cashSession);
  const jornadaCutoff = getSnapshotJornadaCutoff(parsedCashSession);
  const pendingOrders = orders.filter(
    (order) =>
      (order.status === "pending" || order.status === "partial") &&
      isOrderInJornada(order, jornadaCutoff, true),
  );
  const paidOrders = orders.filter(
    (order) => order.status === "paid" && isOrderInJornada(order, jornadaCutoff, false),
  );

  return {
    restaurantName,
    pendingOrders,
    paidOrders,
    cashClose: getCashClose(paidOrders, todayKey),
    dailyStats: getStats(orders, menu, todayStart, todayEnd),
    allTimeStats: getStats(
      orders,
      menu,
      "2000-01-01T00:00:00.000Z",
      "2100-01-01T00:00:00.000Z",
    ),
    statsSummary: getStatsSummary(orders, menu),
    cashSession: parseDashboardCashSession(cashSession),
    historyGrouped,
    promoMonth: summarizePromoMonth(orders),
  };
}

function parseDashboardCashSession(rawValue) {
  if (!rawValue) {
    return {
      openingCash: 0,
      openingConfirmed: false,
      closingReport: null,
      closingHistory: [],
      sessionKey: null,
    };
  }

  try {
    const parsed = JSON.parse(rawValue);
    if (!parsed || typeof parsed !== "object") {
      return {
        openingCash: 0,
        openingConfirmed: false,
        closingReport: null,
        closingHistory: [],
        sessionKey: null,
      };
    }

    return {
      openingCash: Number(parsed.openingCash ?? 0),
      openingConfirmed: Boolean(parsed.openingConfirmed),
      closingReport: parsed.closingReport ?? null,
      closingHistory: Array.isArray(parsed.closingHistory)
        ? parsed.closingHistory
        : [],
      sessionKey: typeof parsed.sessionKey === "string" ? parsed.sessionKey : null,
      jornadaStartedAt:
        typeof parsed.jornadaStartedAt === "string" ? parsed.jornadaStartedAt : null,
    };
  } catch {
    return {
      openingCash: 0,
      openingConfirmed: false,
      closingReport: null,
      closingHistory: [],
      sessionKey: null,
    };
  }
}

async function publishDashboardSnapshot() {
  io.emit("dashboard:snapshot", await buildDashboardSnapshot());
}

// El snapshot del dashboard recalcula todo el historial (estadisticas, cierres,
// etc.). Recalcularlo en cada comanda satura el servidor cuando hay mucho
// trafico. Con este "debounce" agrupamos rafagas de pedidos y publicamos como
// maximo una vez cada DASHBOARD_SNAPSHOT_DEBOUNCE_MS, sin bloquear la respuesta
// al mesero ni el aviso a cocina.
const DASHBOARD_SNAPSHOT_DEBOUNCE_MS = 1200;
let dashboardSnapshotTimer = null;
let dashboardSnapshotPending = false;
let dashboardSnapshotRunning = false;

async function runDashboardSnapshot() {
  if (dashboardSnapshotRunning) {
    dashboardSnapshotPending = true;
    return;
  }
  dashboardSnapshotRunning = true;
  try {
    await publishDashboardSnapshot();
  } catch (error) {
    console.error("No se pudo publicar el snapshot del dashboard:", error);
  } finally {
    dashboardSnapshotRunning = false;
    if (dashboardSnapshotPending) {
      dashboardSnapshotPending = false;
      scheduleDashboardSnapshot();
    }
  }
}

function scheduleDashboardSnapshot(delayMs = DASHBOARD_SNAPSHOT_DEBOUNCE_MS) {
  if (dashboardSnapshotTimer) {
    dashboardSnapshotPending = true;
    return;
  }
  dashboardSnapshotTimer = setTimeout(() => {
    dashboardSnapshotTimer = null;
    void runDashboardSnapshot();
  }, delayMs);
}

app.get("/health", (_, res) => {
  res.json({ ok: true, service: "asados-en-el-barril-server" });
});

app.get("/", (_, res) => {
  res.json({
    ok: true,
    service: "asados-en-el-barril-server",
    message:
      "Servidor Barril activo. Usa /health para probar o /api/dashboard/snapshot para el dashboard publico.",
  });
});

app.get("/api/menu", async (_, res, next) => {
  try {
    const [restaurantName, menu, menuBranchId, menuVersion] = await Promise.all([
      getRestaurantName(),
      getMenu(),
      getSetting("menuBranchId"),
      getSetting("menuVersion"),
    ]);
    res.json({
      restaurantName,
      menu,
      menuBranchId: menuBranchId ?? null,
      menuVersion: menuVersion ?? null,
      menuBranchLabel: getBranchMenuLabel(menuBranchId),
    });
  } catch (error) {
    next(error);
  }
});

function isPrivateLanIpv4(ip) {
  if (ip.startsWith("192.168.")) return true;
  if (ip.startsWith("10.")) return true;
  return /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

function isVirtualNetworkAdapter(name = "") {
  return /virtual|vmware|hyper-v|vethernet|loopback|anydesk|tailscale|hamachi|wsl|docker|npcap|bluetooth|vpn|tap|tun/i.test(
    name,
  );
}

function resolveLocalIp() {
  const interfaces = networkInterfaces();
  const candidates = [];

  for (const [adapterName, values] of Object.entries(interfaces)) {
    if (!values || isVirtualNetworkAdapter(adapterName)) continue;

    for (const detail of values) {
      const family = detail.family;
      if ((family !== "IPv4" && family !== 4) || detail.internal) continue;

      const ip = detail.address;
      if (!ip || ip.startsWith("169.254.")) continue;

      let score = 0;
      if (isPrivateLanIpv4(ip)) score += 100;
      const name = adapterName.toLowerCase();
      if (/wi-?fi|wlan|wireless/i.test(name)) score += 80;
      else if (/eth|ethernet/i.test(name)) score += 10;

      candidates.push({ ip, score, adapterName });
    }
  }

  candidates.sort((left, right) => right.score - left.score);
  return candidates[0]?.ip ?? "127.0.0.1";
}

function resolveLocalIpCandidates() {
  const interfaces = networkInterfaces();
  const seen = new Set();
  const candidates = [];

  for (const [adapterName, values] of Object.entries(interfaces)) {
    if (!values) continue;

    for (const detail of values) {
      const family = detail.family;
      if ((family !== "IPv4" && family !== 4) || detail.internal) continue;

      const ip = detail.address;
      if (!ip || ip.startsWith("169.254.") || seen.has(ip)) continue;

      seen.add(ip);
      candidates.push({
        ip,
        adapterName,
        preferred: ip === resolveLocalIp(),
      });
    }
  }

  return candidates;
}

app.get("/api/dashboard/snapshot", async (_, res, next) => {
  try {
    res.json(await buildDashboardSnapshot());
  } catch (error) {
    next(error);
  }
});

app.get("/api/network-info", async (_, res, next) => {
  try {
    const localIp = resolveLocalIp();
    const publicApiUrl = (await getSetting("publicApiUrl")) ?? "";
    const branchSiteId = await resolveBranchSiteId();
    const tunnel = getTunnelStatus();
    const ownerDashboardUrls = await readOwnerDashboardUrls();
    const permanentMasterDashboardUrl =
      buildPermanentMasterDashboardUrl(ownerDashboardUrls);
    const tunnelRegistryConfigured = isTunnelRegistryConfigured();
    const permanentLinkReady =
      tunnelRegistryConfigured ||
      allBranchSitesHaveOwnerUrl(ownerDashboardUrls);
    const [menuBranchId, menuVersion] = await Promise.all([
      getSetting("menuBranchId"),
      getSetting("menuVersion"),
    ]);
    res.json({
      localIp,
      localApiUrl: `http://${localIp}:4000`,
      localApiUrlCandidates: resolveLocalIpCandidates().map(
        ({ ip, adapterName }) => ({
          ip,
          adapterName,
          localApiUrl: `http://${ip}:4000`,
        }),
      ),
      publicApiUrl,
      branchSiteId,
      branchSiteConfigured: Boolean(branchSiteId),
      menuBranchId: menuBranchId ?? branchSiteId ?? null,
      menuVersion: menuVersion ?? null,
      menuBranchLabel: getBranchMenuLabel(menuBranchId ?? branchSiteId),
      publicUrlIsFixed: Boolean(FIXED_PUBLIC_URL),
      ownerDashboardUrls,
      permanentMasterDashboardUrl,
      permanentLinkReady,
      tunnelRegistryConfigured,
      tunnelRegistryPublicUrl:
        `${process.env.TUNNEL_REGISTRY_PUBLIC_URL ?? ""}`.trim() || null,
      tunnel,
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/tunnel/status", (_, res) => {
  res.json(getTunnelStatus());
});

app.post("/api/tunnel/start", async (_, res, next) => {
  try {
    res.json(await startTunnel());
  } catch (error) {
    next(error);
  }
});

app.post("/api/tunnel/stop", async (_, res, next) => {
  try {
    const status = await stopTunnelProcess();
    await setSetting("publicApiUrl", "");
    io.emit("tunnel:updated", status);
    res.json(status);
  } catch (error) {
    next(error);
  }
});

app.patch("/api/network-info/public-url", async (req, res, next) => {
  try {
    const raw = req.body?.publicApiUrl;
    const publicApiUrl = typeof raw === "string" ? raw.trim() : "";

    if (publicApiUrl && !/^https:\/\//i.test(publicApiUrl)) {
      res
        .status(400)
        .json({ message: "La URL publica debe iniciar con https://." });
      return;
    }

    await setSetting("publicApiUrl", publicApiUrl);
    res.json({ ok: true, publicApiUrl });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/network-info/owner-dashboard-urls", async (req, res, next) => {
  try {
    const current = await readOwnerDashboardUrls();

    for (const siteId of VALID_BRANCH_SITE_IDS) {
      const raw = req.body?.[siteId];
      if (typeof raw !== "string") continue;
      const normalized = raw.trim().replace(/\/+$/, "");
      if (!normalized) continue;
      if (!/^https:\/\//i.test(normalized)) {
        res.status(400).json({
          message: `La URL de ${siteId} debe iniciar con https://.`,
        });
        return;
      }
      current[siteId] = normalized;
    }

    await setSetting("ownerDashboardUrls", JSON.stringify(current));
    res.json({
      ok: true,
      ownerDashboardUrls: current,
      permanentMasterDashboardUrl: buildPermanentMasterDashboardUrl(current),
      permanentLinkReady: allBranchSitesHaveOwnerUrl(current),
    });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/network-info/branch-site", async (req, res, next) => {
  try {
    const branchSiteId = `${req.body?.branchSiteId ?? ""}`.trim();
    if (!VALID_BRANCH_SITE_IDS.has(branchSiteId)) {
      res.status(400).json({ message: "Sede invalida. Usa portoviejo o chone." });
      return;
    }

    await setSetting("branchSiteId", branchSiteId);
    await syncMenuForBranch(branchSiteId);
    const publicApiUrl = `${(await getSetting("publicApiUrl")) ?? ""}`.trim();
    if (publicApiUrl) {
      await setSetting(`sitePublicUrl_${branchSiteId}`, publicApiUrl);
      await updateOwnerDashboardUrlForSite(branchSiteId, publicApiUrl);
      await syncTunnelUrlToRegistry(branchSiteId, publicApiUrl);
    }

    const ownerDashboardUrls = await readOwnerDashboardUrls();
    const menuVersion = (await getSetting("menuVersion")) ?? null;
    res.json({
      ok: true,
      branchSiteId,
      publicApiUrl,
      menuBranchId: branchSiteId,
      menuVersion,
      menuBranchLabel: getBranchMenuLabel(branchSiteId),
      ownerDashboardUrls,
      permanentMasterDashboardUrl:
        buildPermanentMasterDashboardUrl(ownerDashboardUrls),
      permanentLinkReady: allBranchSitesHaveOwnerUrl(ownerDashboardUrls),
    });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/settings/restaurant-name", async (req, res, next) => {
  try {
    const restaurantName = (req.body?.restaurantName ?? "").toString().trim();

    if (!restaurantName) {
      res
        .status(400)
        .json({ message: "El nombre del restaurante no puede estar vacio." });
      return;
    }

    await setSetting("restaurantName", restaurantName);
    res.json({ ok: true, restaurantName });
  } catch (error) {
    next(error);
  }
});

app.get("/api/settings/cash-session", async (_, res, next) => {
  try {
    const cashSession = parseDashboardCashSession(
      await getSetting("cashSession"),
    );
    res.json(cashSession);
  } catch (error) {
    next(error);
  }
});

app.patch("/api/settings/cash-session", async (req, res, next) => {
  try {
    const rawCashSession = await getSetting("cashSession");
    const current = parseDashboardCashSession(rawCashSession);
    let previousJornadaStartedAt = null;
    try {
      const stored = JSON.parse(rawCashSession ?? "");
      if (typeof stored?.jornadaStartedAt === "string") {
        previousJornadaStartedAt = stored.jornadaStartedAt;
      }
    } catch {
      previousJornadaStartedAt = null;
    }
    const startingNewDay =
      req.body?.closingReport === null && Array.isArray(req.body?.closingHistory);
    const openingCash =
      req.body?.openingCash != null ? Number(req.body.openingCash) : current.openingCash;
    const openingConfirmed =
      req.body?.openingConfirmed != null
        ? Boolean(req.body.openingConfirmed)
        : current.openingConfirmed;
    const closingReport =
      req.body?.closingReport !== undefined
        ? req.body.closingReport
        : current.closingReport;
    const closingHistory =
      req.body?.closingHistory !== undefined
        ? Array.isArray(req.body.closingHistory)
          ? req.body.closingHistory
          : []
        : current.closingHistory;
    const sessionKey =
      req.body?.sessionKey !== undefined
        ? typeof req.body.sessionKey === "string"
          ? req.body.sessionKey
          : null
        : current.sessionKey;

    const nextValue = {
      openingCash: Number.isFinite(openingCash) ? openingCash : 0,
      openingConfirmed,
      closingReport: closingReport ?? null,
      closingHistory: closingHistory.slice(0, 100),
      sessionKey: sessionKey ?? null,
      jornadaStartedAt: startingNewDay
        ? new Date().toISOString()
        : previousJornadaStartedAt,
    };

    await setSetting("cashSession", JSON.stringify(nextValue));
    scheduleDashboardSnapshot();
    res.json(nextValue);
  } catch (error) {
    next(error);
  }
});

app.get("/api/orders", async (req, res, next) => {
  try {
    const status = req.query.status?.toString();
    const query = req.query.query?.toString();
    res.json(await listOrders({ status, query }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/orders/kitchen", async (_, res, next) => {
  try {
    res.json(await listOrdersForKitchen());
  } catch (error) {
    next(error);
  }
});

app.get("/api/orders/history", async (req, res, next) => {
  try {
    const date = req.query.date?.toString();
    if (!date) {
      res
        .status(400)
        .json({ message: "La fecha es requerida en formato YYYY-MM-DD." });
      return;
    }

    res.json(await listOrdersByDate(date));
  } catch (error) {
    next(error);
  }
});

app.get("/api/waiters", async (_, res, next) => {
  try {
    res.json(await listWaiters());
  } catch (error) {
    next(error);
  }
});

app.get("/api/waiters/validate", async (req, res, next) => {
  try {
    const name = req.query.name?.toString() ?? "";
    const waiter = await getWaiterByName(name);
    res.json({
      authorized: Boolean(waiter && Number(waiter.active) === 1),
      waiter,
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/waiters", async (req, res, next) => {
  try {
    const name = req.body?.name?.toString() ?? "";
    if (!name.trim()) {
      res.status(400).json({ message: "El nombre del mesero es requerido." });
      return;
    }

    const waiter = await upsertWaiter(name, 1);
    if (!waiter) {
      res.status(400).json({ message: "No se pudo registrar el mesero." });
      return;
    }

    res.status(201).json(waiter);
  } catch (error) {
    next(error);
  }
});

app.patch("/api/waiters/:waiterName", async (req, res, next) => {
  try {
    const waiterName = req.params.waiterName?.toString() ?? "";
    const active = Boolean(req.body?.active);
    const waiter = await setWaiterActive(waiterName, active);

    if (!waiter) {
      res.status(404).json({ message: "Mesero no encontrado." });
      return;
    }

    res.json(waiter);
  } catch (error) {
    next(error);
  }
});

app.delete("/api/waiters/:waiterName", async (req, res, next) => {
  try {
    const waiterName = req.params.waiterName?.toString() ?? "";
    const deletedWaiter = await deleteWaiter(waiterName);

    if (!deletedWaiter) {
      res.status(404).json({ message: "Mesero no encontrado." });
      return;
    }

    res.json({ ok: true, deletedWaiter });
  } catch (error) {
    next(error);
  }
});

app.post("/api/orders", async (req, res, next) => {
  try {
    const { clientName, tableNumber, waiterName, items } = req.body;
    const comment = (req.body?.comment ?? "").toString().trim();
    const expenses = normalizeOrderExpenses(req.body?.expenses);
    const serviceType = normalizeServiceType(req.body?.serviceType);
    const resolvedTableNumber = isPickupServiceType(serviceType)
      ? defaultTableForServiceType(serviceType)
      : `${tableNumber ?? ""}`.trim();

    if (
      !clientName ||
      !resolvedTableNumber ||
      !waiterName ||
      !Array.isArray(items) ||
      items.length === 0
    ) {
      res
        .status(400)
        .json({
          message:
            "Debe enviar nombre del cliente, mesa, mesero y al menos un producto.",
        });
      return;
    }

    const waiter = await getWaiterByName(waiterName);
    if (!waiter || Number(waiter.active) !== 1) {
      res
        .status(403)
        .json({
          message: "Mesero no autorizado. Solicite activacion en la laptop.",
        });
      return;
    }

    const menu = await getMenu();
    const normalizedItems = items.map((item) => ({
      menuItemId: item.menuItemId,
      quantity: Number(item.quantity) || 1,
      weightGrams: item.weightGrams != null ? Number(item.weightGrams) : null,
      weightBreakdown: Array.isArray(item.weightBreakdown)
        ? item.weightBreakdown.map((grams) => Number(grams))
        : null,
      unitPrice: item.unitPrice != null ? Number(item.unitPrice) : null,
      subtotal: item.subtotal != null ? Number(item.subtotal) : null,
      pricingMode: item.pricingMode ?? null,
      weightFormula: item.weightFormula ?? null,
      notes: typeof item.notes === "string" ? item.notes : "",
    }));

    const summarizedItems = summarizeItems(normalizedItems, menu);
    const total = calculateOrderTotal(summarizedItems, menu, expenses, serviceType);
    const order = {
      id: `COM-${nanoid(6).toUpperCase()}`,
      clientName,
      tableNumber: resolvedTableNumber,
      serviceType,
      waiterName,
      status: "pending",
      kitchenStatus: "pendiente",
      paymentMethod: null,
      total,
      createdAt: new Date().toISOString(),
      paidAt: null,
      items: summarizedItems,
      expenses,
      comments: comment
        ? [
            {
              text: comment,
              createdAt: new Date().toISOString(),
              author: waiterName,
              kind: "initial",
            },
          ]
        : [],
    };

      await createOrder(order);
    // Avisar a cocina y responder al mesero de inmediato; el snapshot del
    // dashboard (pesado) se publica en segundo plano para no demorar la comanda.
    io.emit("order:new", order);
    res
      .status(201)
      .json({
        ...order,
        printer: { printed: false, reason: "awaiting-laptop-auto-print" },
      });
    scheduleDashboardSnapshot();
  } catch (error) {
    next(error);
  }
});

app.patch("/api/orders/:orderId", async (req, res, next) => {
  try {
    const { orderId } = req.params;

    // Validar que el orderId tiene formato válido (prevención de duplicados)
    if (
      !orderId ||
      typeof orderId !== "string" ||
      !orderId.startsWith("COM-")
    ) {
      res.status(400).json({ message: "ID de orden inválido." });
      return;
    }
    const { clientName, tableNumber, waiterName, items } = req.body;
    const comment = (req.body?.comment ?? "").toString().trim();
    const expenses =
      req.body?.expenses !== undefined
        ? normalizeOrderExpenses(req.body?.expenses)
        : undefined;
    const serviceType = req.body?.serviceType != null
      ? normalizeServiceType(req.body.serviceType)
      : undefined;
    const resolvedTableNumber = serviceType && isPickupServiceType(serviceType)
      ? defaultTableForServiceType(serviceType)
      : `${tableNumber ?? ""}`.trim();

    if (
      !clientName ||
      !resolvedTableNumber ||
      !waiterName ||
      !Array.isArray(items) ||
      items.length === 0
    ) {
      res
        .status(400)
        .json({
          message:
            "Debe enviar nombre del cliente, mesa, mesero y al menos un producto.",
        });
      return;
    }

    const waiter = await getWaiterByName(waiterName);
    if (!waiter || Number(waiter.active) !== 1) {
      res
        .status(403)
        .json({
          message: "Mesero no autorizado. Solicite activacion en la laptop.",
        });
      return;
    }

    const currentOrder = await getOrderById(orderId);
    if (!currentOrder) {
      res.status(404).json({ message: "Cuenta no encontrada." });
      return;
    }

    if (currentOrder.status === "paid") {
      res
        .status(409)
        .json({ message: "La cuenta ya esta pagada y no se puede modificar." });
      return;
    }

    const cashierEdit = req.body?.cashierEdit === true;
    const ownerWaiter = `${currentOrder.waiterName ?? ""}`.trim().replace(/\s+/g, " ").toLowerCase();
    const editorWaiter = `${waiterName ?? ""}`.trim().replace(/\s+/g, " ").toLowerCase();
    if (!cashierEdit && ownerWaiter && ownerWaiter !== editorWaiter) {
      res.status(403).json({
        message: `Solo ${currentOrder.waiterName} puede agregar o quitar en esta cuenta. Los demás pueden verla.`,
      });
      return;
    }

    const menu = await getMenu();
    const normalizedItems = items.map((item) => ({
      menuItemId: item.menuItemId,
      quantity: Number(item.quantity) || 1,
      weightGrams: item.weightGrams != null ? Number(item.weightGrams) : null,
      weightBreakdown: Array.isArray(item.weightBreakdown)
        ? item.weightBreakdown.map((grams) => Number(grams))
        : null,
      unitPrice: item.unitPrice != null ? Number(item.unitPrice) : null,
      subtotal: item.subtotal != null ? Number(item.subtotal) : null,
      pricingMode: item.pricingMode ?? null,
      weightFormula: item.weightFormula ?? null,
      notes: typeof item.notes === "string" ? item.notes : "",
    }));

    const mergedItems = preserveWeightFromCurrentOrder(
      normalizedItems,
      currentOrder.items,
    );
    const summarizedItems = summarizeItems(mergedItems, menu);
    const total = calculateOrderTotal(
      summarizedItems,
      menu,
      expenses ?? currentOrder.expenses ?? [],
      serviceType ?? currentOrder.serviceType,
    );
    const updatedOrder = await updateOrderWithItems(orderId, {
      clientName,
      tableNumber: resolvedTableNumber,
      serviceType,
      waiterName: currentOrder.waiterName || waiterName,
      total,
      items: summarizedItems,
      expenses,
      comment,
    });

    io.emit("order:updated", updatedOrder);
    if (updatedOrder.status === "paid") {
      io.emit("order:paid", updatedOrder);
    }
    res.json(updatedOrder);
    scheduleDashboardSnapshot();
  } catch (error) {
    if (error?.code === "ORDER_LOCKED") {
      res.status(409).json({ message: error.message });
      return;
    }

    if (error?.code === "PAID_AMOUNT_EXCEEDS_TOTAL") {
      res.status(409).json({ message: error.message });
      return;
    }

    next(error);
  }
});

app.patch("/api/orders/:orderId/kitchen-status", async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const kitchenStatus = req.body?.kitchenStatus?.toString() ?? "";

    if (
      !["pendiente", "en_preparacion", "completado"].includes(kitchenStatus)
    ) {
      res.status(400).json({ message: "Estado de cocina invalido." });
      return;
    }

    const currentOrder = await getOrderById(orderId);
    if (!currentOrder) {
      res.status(404).json({ message: "Cuenta no encontrada." });
      return;
    }

    if (
      currentOrder.status === "paid" &&
      !isPickupServiceType(currentOrder.serviceType)
    ) {
      res
        .status(409)
        .json({
          message: "La cuenta ya esta pagada y no se puede mover en cocina.",
        });
      return;
    }

    const updatedOrder = await updateOrderKitchenStatus(orderId, kitchenStatus);
    io.emit("order:kitchen-updated", updatedOrder);
    res.json(updatedOrder);
    scheduleDashboardSnapshot();
  } catch (error) {
    if (error?.code === "INVALID_KITCHEN_STATUS") {
      res.status(400).json({ message: error.message });
      return;
    }

    next(error);
  }
});

app.patch("/api/orders/:orderId/dispatch", async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const currentOrder = await getOrderById(orderId);
    if (!currentOrder) {
      res.status(404).json({ message: "Cuenta no encontrada." });
      return;
    }

    const updatedOrder = await markOrderDispatched(orderId);
    if (!updatedOrder) {
      res.status(404).json({ message: "Cuenta no encontrada." });
      return;
    }

    io.emit("order:dispatched", updatedOrder);
    io.emit("order:updated", updatedOrder);
    res.json(updatedOrder);
    scheduleDashboardSnapshot();
  } catch (error) {
    if (
      error?.code === "NOT_PICKUP_ORDER" ||
      error?.code === "ORDER_NOT_PAID" ||
      error?.code === "KITCHEN_NOT_READY"
    ) {
      res.status(409).json({ message: error.message });
      return;
    }

    if (`${error?.message ?? ""}`.includes("dispatched_at")) {
      res.status(500).json({
        message:
          "Falta actualizar la base de datos. Reinicia el servidor e intenta de nuevo.",
      });
      return;
    }

    next(error);
  }
});

app.post("/api/orders/:orderId/print", async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const order = await getOrderById(orderId);
    if (!order) {
      res.status(404).json({ message: "Cuenta no encontrada." });
      return;
    }

    const restaurantName = await getRestaurantName();
    const printer = await printKitchenTicket(order, restaurantName);
    res.json(printer);
  } catch (error) {
    next(error);
  }
});

app.patch("/api/orders/:orderId/pay", async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const { paymentMethod, amount, tenderedAmount, transferenceNumber } =
      req.body;

    if (!["efectivo", "transferencia"].includes(paymentMethod)) {
      res.status(400).json({ message: "Metodo de pago invalido." });
      return;
    }

    const order = await getOrderById(orderId);
    if (!order) {
      res.status(404).json({ message: "Cuenta no encontrada." });
      return;
    }

    if (order.balanceDue <= 0) {
      res
        .status(400)
        .json({ message: "La cuenta ya esta completamente pagada." });
      return;
    }

    const requestedAmount = amount != null ? Number(amount) : order.balanceDue;
    const normalizedAmount =
      Math.round((requestedAmount + Number.EPSILON) * 100) / 100;
    const maxAmount =
      Math.round((order.balanceDue + Number.EPSILON) * 100) / 100;

    if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
      res
        .status(400)
        .json({ message: "El monto del abono debe ser mayor a cero." });
      return;
    }

    const normalizedTransferNumber = `${transferenceNumber ?? ""}`.trim();
    if (paymentMethod === "transferencia" && !normalizedTransferNumber) {
      res
        .status(400)
        .json({
          message: "El número de comprobante es obligatorio en transferencia.",
        });
      return;
    }

    if (normalizedAmount > maxAmount) {
      res
        .status(400)
        .json({ message: "El abono no puede superar el saldo pendiente." });
      return;
    }

    const normalizedTendered =
      paymentMethod === "efectivo"
        ? Math.round(
            (Number(tenderedAmount ?? normalizedAmount) + Number.EPSILON) * 100,
          ) / 100
        : normalizedAmount;

    if (
      !Number.isFinite(normalizedTendered) ||
      normalizedTendered < normalizedAmount
    ) {
      res
        .status(400)
        .json({
          message:
            "En efectivo, el valor recibido no puede ser menor al abono.",
        });
      return;
    }

    const changeGiven =
      paymentMethod === "efectivo"
        ? Math.round(
            (Math.max(normalizedTendered - normalizedAmount, 0) +
              Number.EPSILON) *
              100,
          ) / 100
        : 0;

    const paidAt = new Date().toISOString();
    const payServiceType =
      req.body?.serviceType != null
        ? normalizeServiceType(req.body.serviceType)
        : null;
    const updatedOrder = await addOrderPayment(
      orderId,
      paymentMethod,
      normalizedAmount,
      normalizedTendered,
      changeGiven,
      paidAt,
      normalizedTransferNumber,
      payServiceType,
    );

    io.emit("order:updated", updatedOrder);
    if (updatedOrder.status === "paid") {
      io.emit("order:paid", updatedOrder);
    }

    res.json(updatedOrder);
    scheduleDashboardSnapshot();
  } catch (error) {
    next(error);
  }
});

app.delete("/api/orders/:orderId", async (req, res, next) => {
  try {
    const { orderId } = req.params;

    if (
      !orderId ||
      typeof orderId !== "string" ||
      !orderId.startsWith("COM-")
    ) {
      res.status(400).json({ message: "ID de orden invalido." });
      return;
    }

    const order = await getOrderById(orderId);
    if (!order) {
      res.status(404).json({ message: "Cuenta no encontrada." });
      return;
    }

    if (order.status === "paid") {
      res
        .status(409)
        .json({ message: "La cuenta ya esta pagada y no se puede eliminar." });
      return;
    }

    const removed = await deleteOrderById(orderId);
    if (!removed) {
      res.status(404).json({ message: "Cuenta no encontrada." });
      return;
    }

    io.emit("order:updated", { id: orderId, deleted: true });
    res.json({ ok: true, orderId });
    scheduleDashboardSnapshot();
  } catch (error) {
    next(error);
  }
});

app.get("/api/stats", async (req, res, next) => {
  try {
    const menu = await getMenu();
    const orders = await listOrders();
    const from =
      req.query.from?.toString() ??
      `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
    const to =
      req.query.to?.toString() ??
      `${new Date().toISOString().slice(0, 10)}T23:59:59.999Z`;
    res.json(getStats(orders, menu, from, to));
  } catch (error) {
    next(error);
  }
});

app.get("/api/stats-summary", async (req, res, next) => {
  try {
    const menu = await getMenu();
    const orders = await listOrders();
    res.json(getStatsSummary(orders, menu));
    scheduleDashboardSnapshot();
  } catch (error) {
    next(error);
  }
});

app.get("/api/diagnostics/duplicates", async (req, res, next) => {
  try {
    const orders = await listOrders();
    const duplicates = detectDuplicateOrders(orders);
    res.json({
      totalOrders: orders.length,
      duplicatesFound: duplicates.length,
      duplicates,
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/cash-close", async (req, res, next) => {
  try {
    const orders = await listOrders();
    const date = req.query.date?.toString() ?? getDateKey(new Date().toISOString());
    res.json(getCashClose(orders, date));
  } catch (error) {
    next(error);
  }
});

app.get("/api/backup/json", async (_, res, next) => {
  try {
    const data = await exportAllData();
    res.json(data);
  } catch (error) {
    next(error);
  }
});

app.post("/api/restore/json", async (req, res, next) => {
  try {
    const payload = req.body;
    if (!payload) {
      res.status(400).json({ message: "Payload JSON requerido." });
      return;
    }

    await restoreData(payload);
    io.emit("data:restored");
      await publishDashboardSnapshot();
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post("/api/db/vacuum", async (_, res, next) => {
  try {
    await vacuumDatabase();
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post("/api/cleanup", async (req, res, next) => {
  try {
    const before = req.body?.before;
    if (!before) {
      res
        .status(400)
        .json({ message: "Debe indicar fecha antes de YYYY-MM-DD." });
      return;
    }

    await deleteOrdersOlderThan(`${before}T00:00:00.000Z`);
      await publishDashboardSnapshot();
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post("/api/cleanup/all", async (req, res, next) => {
  try {
    await deleteAllOrders();
    await setSetting(
      "cashSession",
      JSON.stringify({
        openingCash: 0,
        openingConfirmed: false,
        closingReport: null,
        closingHistory: [],
        sessionKey: null,
      }),
    );
    await publishDashboardSnapshot();
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.use((error, _, res, __) => {
  // eslint-disable-next-line no-console
  console.error(error);
  const status = Number(error?.status);
  if (Number.isInteger(status) && status >= 400 && status < 600) {
    res.status(status).json({ message: error.message || "Solicitud invalida." });
    return;
  }
  res.status(500).json({ message: "Error interno del servidor." });
});

io.on("connection", async (socket) => {
  try {
    socket.emit("dashboard:snapshot", await buildDashboardSnapshot());
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("Failed to send dashboard snapshot", error);
  }
});

const PORT = process.env.PORT || 4000;

await initializeDatabase();
await bootstrapBranchSiteId();

// Ensure backups directory exists and schedule periodic copies of the DB file.
const DATA_DIR = fileURLToPath(new URL("../data/", import.meta.url));
const BACKUPS_DIR = path.join(DATA_DIR, "backups");
try {
  // Create backups dir if missing
  // eslint-disable-next-line no-console
  if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });
} catch (e) {
  // ignore
}

async function performPeriodicBackup() {
  try {
    const src = path.join(DATA_DIR, "barril.sqlite");
    if (!fs.existsSync(src)) return;

    const dest = path.join(BACKUPS_DIR, `barril-${new Date()
      .toISOString()
      .replace(/[:.]/g, "-")}.sqlite`);
    // Copia asincrona para NO bloquear el event loop mientras se copia toda la
    // base (importante cuando hay muchos pedidos en simultaneo).
    await fs.promises.copyFile(src, dest);
    // eslint-disable-next-line no-console
    console.log("Backup saved to", dest);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("Backup failed", err);
  }
}

// Schedule backup every 15 minutes
setInterval(performPeriodicBackup, 15 * 60 * 1000);
// Also run one at startup
performPeriodicBackup();

httpServer.listen(PORT, () => {
  const localIp = resolveLocalIp();
  // eslint-disable-next-line no-console
  console.log(`Server running on http://localhost:${PORT}`);
  // eslint-disable-next-line no-console
  console.log(`Meseros/cocina: http://${localIp}:${PORT}`);

  bootstrapPublicAccess().catch((error) => {
    // eslint-disable-next-line no-console
    console.error("Public access bootstrap failed", error);
  });
});
