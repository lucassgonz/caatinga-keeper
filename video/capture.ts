/**
 * Smooth screen capture of a Playwright page via the DevTools screencast:
 * every composited frame is written to disk with its real timestamp, then
 * encoded as constant-30fps H.264 with ffmpeg (variable frame durations kept).
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { Page } from "playwright-core";

export interface Capture {
  stop(): Promise<{ frames: number; seconds: number }>;
  /** seconds since capture start */
  now(): number;
}

export async function startCapture(page: Page, dir: string): Promise<Capture> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  const stamps: number[] = [];
  const t0 = Date.now() / 1000;
  let n = 0;
  cdp.on("Page.screencastFrame", async (f: any) => {
    const i = n++;
    writeFileSync(join(dir, `${String(i).padStart(6, "0")}.jpg`), Buffer.from(f.data, "base64"));
    stamps[i] = f.metadata?.timestamp ?? Date.now() / 1000;
    cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
  return {
    now: () => Date.now() / 1000 - t0,
    async stop() {
      const tEnd = Date.now() / 1000;
      await cdp.send("Page.stopScreencast").catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
      const lines: string[] = ["ffconcat version 1.0"];
      for (let i = 0; i < n; i++) {
        const start = i === 0 ? t0 : stamps[i]; // first frame covers the gap from capture start
        const next = i + 1 < n ? stamps[i + 1] : tEnd;
        const dur = Math.max(0.001, next - start);
        lines.push(`file '${String(i).padStart(6, "0")}.jpg'`, `duration ${dur.toFixed(4)}`);
      }
      if (n) lines.push(`file '${String(n - 1).padStart(6, "0")}.jpg'`);
      writeFileSync(join(dir, "frames.ffconcat"), lines.join("\n"));
      writeFileSync(join(dir, "meta.json"), JSON.stringify({ t0, tEnd, frames: n }));
      return { frames: n, seconds: tEnd - t0 };
    },
  };
}

/** Encode a capture dir to a 30fps mp4 (optionally only [from, to] seconds). */
export function encodeCapture(dir: string, out: string, opts: { from?: number; to?: number; speed?: number } = {}) {
  const vf = [
    opts.speed && opts.speed !== 1 ? `setpts=PTS/${opts.speed}` : "",
    "fps=30",
    "scale=1920:1080:flags=lanczos",
    "format=yuv420p",
  ].filter(Boolean).join(",");
  const trim = [
    ...(opts.from !== undefined ? ["-ss", opts.from.toFixed(3)] : []),
    ...(opts.to !== undefined ? ["-to", opts.to.toFixed(3)] : []),
  ];
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", ...trim, "-i", join(dir, "frames.ffconcat"),
    "-vf", vf, "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-an", out], { stdio: "inherit" });
}
