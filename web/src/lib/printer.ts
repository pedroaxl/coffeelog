import { create } from "zustand";
import type { EncodedImage, NiimbotAbstractClient, PrintDirection } from "@mmote/niimbluelib";

/**
 * Direct printing to a Niimbot label printer from the browser, over Web
 * Bluetooth or Web Serial (USB), via niimbluelib. The server still renders the
 * label; this fetches it at the printer's native dpi, rotates it for how the
 * roll feeds, and hands the printer 1-bit pixels. No vendor app involved.
 */

// Loaded on first connect so the protocol library stays out of the main bundle.
const loadLib = () => import("@mmote/niimbluelib");

// PageColorType.SingleColor, inlined so this module needs no runtime import.
const SINGLE_COLOR = 0;

export type Transport = "bluetooth" | "serial";

export const supportsTransport = (t: Transport): boolean =>
  typeof navigator !== "undefined" && (t === "bluetooth" ? "bluetooth" in navigator : "serial" in navigator);

// B1 values, used only if the connected model is missing from niimbluelib's library.
const FALLBACK = { dpi: 203, printheadPixels: 384, printDirection: "top" as PrintDirection, task: "B1" as const };

export interface PrintGeometry {
  width: number;
  height: number;
  scale: number;
}

/**
 * Canvas size for a label after rotating it `rotation` degrees clockwise and,
 * if needed, shrinking it so the dimension that runs across the printhead fits
 * it (with direction "top" that's the width; with "left" the printer rotates
 * again, so it's the height).
 */
export function printGeometry(
  w: number,
  h: number,
  rotation: number,
  printheadPixels: number,
  direction: PrintDirection
): PrintGeometry {
  const quarter = rotation === 90 || rotation === 270;
  const rw = quarter ? h : w;
  const rh = quarter ? w : h;
  const across = direction === "top" ? rw : rh;
  const scale = Math.min(1, printheadPixels / across);
  return { width: Math.round(rw * scale), height: Math.round(rh * scale), scale };
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Couldn't load label ${src}`));
    img.src = src;
  });
}

/**
 * niimbluelib prints every pixel that isn't pure white, so antialiased edges
 * would bleed into black. Snap to black/white at mid-gray instead.
 */
function threshold(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const data = ctx.getImageData(0, 0, w, h);
  const px = data.data;
  for (let i = 0; i < px.length; i += 4) {
    const lum = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    const v = lum < 128 ? 0 : 255;
    px[i] = px[i + 1] = px[i + 2] = v;
    px[i + 3] = 255;
  }
  ctx.putImageData(data, 0, 0);
}

async function encodeLabel(
  unitId: number,
  dpi: number,
  rotation: number,
  printheadPixels: number,
  direction: PrintDirection
): Promise<EncodedImage> {
  const img = await loadImage(`/api/labels/unit/${unitId}.png?dpi=${dpi}&mono=1`);
  const g = printGeometry(img.naturalWidth, img.naturalHeight, rotation, printheadPixels, direction);
  const canvas = document.createElement("canvas");
  canvas.width = g.width;
  canvas.height = g.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, g.width, g.height);
  ctx.translate(g.width / 2, g.height / 2);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.scale(g.scale, g.scale);
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  threshold(ctx, g.width, g.height);
  const { ImageEncoder } = await loadLib();
  return ImageEncoder.encodeCanvas(canvas, SINGLE_COLOR, direction);
}

export type PrinterStatus = "disconnected" | "connecting" | "connected" | "printing";

interface PrinterState {
  client: NiimbotAbstractClient | null;
  status: PrinterStatus;
  model: string | null;
  progress: { page: number; total: number } | null;
  /** Must be called straight from a user gesture: it opens the browser's device picker. */
  connect: (transport: Transport) => Promise<void>;
  disconnect: () => Promise<void>;
  print: (unitIds: number[], opts: { rotation: number; density: number }) => Promise<void>;
}

/**
 * One connection for the whole app session — it survives navigating between
 * screens, but a page reload means picking the printer again.
 */
export const usePrinter = create<PrinterState>((set, get) => ({
  client: null,
  status: "disconnected",
  model: null,
  progress: null,

  connect: async (transport) => {
    await get().client?.disconnect();
    const { instantiateClient } = await loadLib();
    const client = instantiateClient(transport);
    client.on("disconnect", () => {
      if (get().client === client) set({ client: null, status: "disconnected", model: null, progress: null });
    });
    client.on("printprogress", (e) => set({ progress: { page: e.page, total: e.pagesTotal } }));
    set({ client, status: "connecting" });
    try {
      await client.connect();
      set({ status: "connected", model: client.getModelMetadata()?.model ?? client.getPrinterInfo().modelId?.toString() ?? null });
    } catch (e) {
      set({ client: null, status: "disconnected" });
      throw e;
    }
  },

  disconnect: async () => {
    const { client } = get();
    set({ client: null, status: "disconnected", model: null, progress: null });
    await client?.disconnect();
  },

  print: async (unitIds, { rotation, density }) => {
    const { client } = get();
    if (!client || unitIds.length === 0) return;
    const meta = client.getModelMetadata();
    const dpi = meta?.dpi ?? FALLBACK.dpi;
    const head = meta?.printheadPixels ?? FALLBACK.printheadPixels;
    const direction = meta?.printDirection ?? FALLBACK.printDirection;
    const clamped = meta ? Math.min(meta.densityMax, Math.max(meta.densityMin, density)) : density;

    set({ status: "printing", progress: { page: 0, total: unitIds.length } });
    try {
      const pages: EncodedImage[] = [];
      for (const id of unitIds) pages.push(await encodeLabel(id, dpi, rotation, head, direction));

      const task = client.protocol.newPrintTask(client.getPrintTaskType() ?? FALLBACK.task, {
        totalPages: pages.length,
        density: clamped,
        pageColor: SINGLE_COLOR,
        statusPollIntervalMs: 100,
        statusTimeoutMs: 8_000,
      });
      try {
        await task.printInit();
        for (const page of pages) {
          await task.printPage(page, 1);
          await task.waitForPageFinished();
        }
        await task.waitForFinished();
      } finally {
        await task.printEnd();
      }
    } finally {
      if (get().client === client) set({ status: "connected", progress: null });
    }
  },
}));
