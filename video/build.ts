/**
 * Video editor: assembles video/demo.mp4 from
 *   - motion-graphics pitch scenes  video/build/pitch-<id>.mp4   (node video/record-pitch.ts)
 *   - live testnet demo footage     video/build/demo-raw.mp4 + beats.json (node video/record.ts)
 *   - narration                     video/audio/scene1..8.wav     (node video/narrate.ts)
 * Each scene lasts as long as its narration line (+ lead-in/tail). Demo scenes are
 * cut from the "beats" (key moments) of the raw capture, retimed to fit, and
 * crossfaded. A synthesized ambient bed is ducked under the voice.
 *   node video/build.ts
 * Output: video/demo.mp4, video/demo.srt
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const V = join(ROOT, "video");
const B = join(V, "build");
const LEAD = 0.5, TAIL = 0.9, XF = 0.5, SEG_XF = 0.25;
const PITCH: Record<number, string> = { 1: "hook", 2: "problem", 3: "solution", 8: "close" };

const ff = (args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { stdio: "inherit" });
const probe = (f: string) => Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f]).toString().trim());
const audio = (n: number) => join(V, "audio", `scene${n}.wav`);
const enc = ["-c:v", "libx264", "-preset", "medium", "-crf", "17", "-pix_fmt", "yuv420p", "-r", "30", "-an"];

const beatsFile = JSON.parse(readFileSync(join(B, "beats.json"), "utf8")) as { beats: { scene: number; t: number; len: number; note: string }[] };
const raw = join(B, "demo-raw.mp4");

const scenes = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ n, voice: probe(audio(n)), len: probe(audio(n)) + LEAD + TAIL, file: join(B, `scene${n}.mp4`) }));

for (const s of scenes) {
  if (PITCH[s.n]) {
    ff(["-i", join(B, `pitch-${PITCH[s.n]}.mp4`), "-vf", `tpad=stop_mode=clone:stop_duration=2,trim=0:${s.len.toFixed(3)},setpts=PTS-STARTPTS`, ...enc, s.file]);
    console.log(`scene ${s.n}: pitch ${PITCH[s.n]} ${s.len.toFixed(1)}s`);
    continue;
  }
  const segs = beatsFile.beats.filter((b) => b.scene === s.n);
  if (!segs.length) throw new Error(`no beats for scene ${s.n}`);
  const rawLen = segs.reduce((a, b) => a + b.len, 0) - SEG_XF * (segs.length - 1);
  const factor = s.len / rawLen; // >1 slows down, <1 speeds up
  const parts = segs.map((b, i) => `[0:v]trim=${b.t.toFixed(3)}:${(b.t + b.len).toFixed(3)},setpts=PTS-STARTPTS,fps=30,format=yuv420p[s${i}]`);
  let last = "s0", acc = segs[0].len;
  for (let i = 1; i < segs.length; i++) {
    parts.push(`[${last}][s${i}]xfade=transition=fade:duration=${SEG_XF}:offset=${(acc - SEG_XF).toFixed(3)}[x${i}]`);
    last = `x${i}`;
    acc += segs[i].len - SEG_XF;
  }
  parts.push(`[${last}]setpts=PTS*${factor.toFixed(5)},fps=30,tpad=stop_mode=clone:stop_duration=1,trim=0:${s.len.toFixed(3)}[v]`);
  ff(["-i", raw, "-filter_complex", parts.join(";"), "-map", "[v]", ...enc, s.file]);
  console.log(`scene ${s.n}: ${segs.length} beats, ${rawLen.toFixed(1)}s raw -> ${s.len.toFixed(1)}s (x${(1 / factor).toFixed(2)} speed)`);
}

// ---- assemble: crossfade video, place narration, duck music ----
const starts: number[] = [];
let t = 0;
for (const s of scenes) { starts.push(t); t += s.len - XF; }
const total = t + XF;

const inputs: string[] = [];
for (const s of scenes) inputs.push("-i", s.file);
for (const s of scenes) inputs.push("-i", audio(s.n));
const N = scenes.length;
const g: string[] = [];
let lastV = "0:v", acc = scenes[0].len;
for (let i = 1; i < N; i++) {
  const tr = i === N - 1 ? "fadeblack" : i <= 3 ? "smoothleft" : "fade";
  g.push(`[${lastV}][${i}:v]xfade=transition=${tr}:duration=${XF}:offset=${(acc - XF).toFixed(3)}[v${i}]`);
  lastV = `v${i}`;
  acc += scenes[i].len - XF;
}
g.push(`[${lastV}]fade=t=in:st=0:d=0.6,fade=t=out:st=${(total - 1).toFixed(3)}:d=1[vout]`);
for (let i = 0; i < N; i++) {
  const d = Math.round((starts[i] + LEAD) * 1000);
  g.push(`[${N + i}:a]aresample=48000,aformat=channel_layouts=mono,highpass=f=70,acompressor=threshold=-20dB:ratio=3:attack=5:release=120,adelay=${d}[n${i}]`);
}
g.push(`${Array.from({ length: N }, (_, i) => `[n${i}]`).join("")}amix=inputs=${N}:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=9,aformat=channel_layouts=stereo,asplit[voice][key]`);
// ambient bed: slow-breathing A-minor-9 pad, low-passed, with a soft echo tail
const pad = [110, 164.81, 220, 261.63, 329.63, 493.88]
  .map((f, i) => `${(0.16 / (1 + i * 0.35)).toFixed(3)}*sin(2*PI*${f}*t)*(0.6+0.4*sin(2*PI*${(0.05 + i * 0.013).toFixed(3)}*t+${i}))`)
  .join("+");
g.push(`aevalsrc='${pad}':s=48000:d=${total.toFixed(2)},lowpass=f=1400,aecho=0.8:0.6:400|700:0.25|0.18,volume=-11dB,aformat=channel_layouts=stereo,afade=t=in:d=2,afade=t=out:st=${(total - 3).toFixed(2)}:d=3[bed]`);
g.push(`[bed][key]sidechaincompress=threshold=0.03:ratio=6:attack=30:release=600[ducked]`);
g.push(`[voice][ducked]amix=inputs=2:normalize=0:duration=first,apad,atrim=0:${total.toFixed(3)}[aout]`);

const final = join(V, "demo.mp4");
ff([...inputs, "-filter_complex", g.join(";"), "-map", "[vout]", "-map", "[aout]",
  "-c:v", "libx264", "-preset", "slow", "-crf", "18", "-pix_fmt", "yuv420p", "-r", "30",
  "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", final]);

// ---- subtitles: script sentences, timed proportionally inside each narration line ----
const md = readFileSync(join(V, "VOICEOVER_SCRIPT.md"), "utf8");
const lines = [...md.matchAll(/^## scene(\d+)[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/gm)].map((m) => ({ n: Number(m[1]), text: m[2].trim() }));
const ts = (x: number) => {
  const ms = Math.round(x * 1000), h = Math.floor(ms / 3600000), mi = Math.floor((ms % 3600000) / 60000), se = Math.floor((ms % 60000) / 1000);
  return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:${String(se).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
};
let srt = "", k = 1;
scenes.forEach((s, i) => {
  const sentences = (lines.find((l) => l.n === s.n)?.text ?? "").match(/[^.!?]+[.!?]+/g) ?? [];
  const chars = sentences.reduce((a, x) => a + x.length, 0);
  let c = starts[i] + LEAD;
  for (const sen of sentences) {
    const d = (sen.length / chars) * s.voice;
    srt += `${k++}\n${ts(c)} --> ${ts(c + d - 0.05)}\n${sen.trim()}\n\n`;
    c += d;
  }
});
writeFileSync(join(V, "demo.srt"), srt);
console.log(`\n✔ ${final}  (${total.toFixed(1)}s${total > 180 ? "  ⚠ OVER 3:00" : ""}) + demo.srt`);
