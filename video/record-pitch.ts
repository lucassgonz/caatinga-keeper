/**
 * Records the motion-graphics pitch scenes (video/pitch.html) as smooth video,
 * each one timed to its narration clip.
 *   node video/record-pitch.ts
 * Output: video/build/pitch-<scene>.mp4
 */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { startCapture, encodeCapture } from "./capture.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const B = join(ROOT, "video", "build");
mkdirSync(B, { recursive: true });
export const PITCH: Record<number, string> = { 1: "hook", 2: "problem", 3: "solution", 8: "close" };
export const LEAD = 0.5, TAIL = 0.9;

const dur = (n: number) =>
  Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(ROOT, "video", "audio", `scene${n}.wav`)]).toString().trim());

const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? "msedge", headless: true });
const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
const pick = process.argv.slice(2);
for (const [n, id] of Object.entries(PITCH).filter(([, id]) => !pick.length || pick.includes(id))) {
  const total = dur(Number(n)) + LEAD + TAIL;
  const page = await ctx.newPage();
  await page.goto("about:blank");
  const dir = join(B, `cap-${id}`);
  const cap = await startCapture(page, dir);
  await page.goto(pathToFileURL(join(ROOT, "video", "pitch.html")).href + `?scene=${id}&d=${(total - 0.4).toFixed(2)}`);
  const loadedAt = cap.now();
  await page.waitForTimeout(total * 1000 + 200);
  await cap.stop();
  encodeCapture(dir, join(B, `pitch-${id}.mp4`), { from: loadedAt, to: loadedAt + total });
  console.log(`pitch ${id}: ${total.toFixed(1)}s`);
  await page.close();
}
await browser.close();
