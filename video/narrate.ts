/**
 * Generates the narration with VoiceStudio (local, on-device voice cloning).
 *   node video/narrate.ts [voiceId] [--only 3,5] [--force]
 * Reads `## sceneN` blocks from video/VOICEOVER_SCRIPT.md, writes video/audio/sceneN.wav.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = process.env.VOICESTUDIO_CLI ?? join(process.env.LOCALAPPDATA ?? "", "Programs", "VoiceStudio", "resources", "cli", "voicestudio.exe");
const args = process.argv.slice(2);
const voice = args.find((a) => !a.startsWith("--") && !/^\d+(,\d+)*$/.test(a)) ?? process.env.NARRATOR_VOICE ?? "71e0fed6";
const onlyIdx = args.indexOf("--only");
const only = onlyIdx >= 0 ? args[onlyIdx + 1].split(",").map(Number) : null;
const force = args.includes("--force");

const md = readFileSync(join(ROOT, "video", "VOICEOVER_SCRIPT.md"), "utf8");
const scenes = [...md.matchAll(/^## scene(\d+)[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/gm)].map((m) => ({ n: Number(m[1]), text: m[2].trim() }));

for (const s of scenes) {
  if (only && !only.includes(s.n)) continue;
  const out = join(ROOT, "video", "audio", `scene${s.n}.wav`);
  if (existsSync(out) && !force && !only) {
    console.log(`scene${s.n}: exists, skipping`);
    continue;
  }
  const t0 = Date.now();
  execFileSync(CLI, ["speak", "--voice", voice, "--engine", "voxcpm2", "--language", "english", "-o", out, "--overwrite", s.text], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  console.log(`scene${s.n}: done in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
