type Level = "debug" | "info" | "warn" | "error";

const COLORS: Record<Level, string> = {
  debug: "\x1b[90m",
  info: "\x1b[36m",
  warn: "\x1b[33m",
  error: "\x1b[31m",
};
const RESET = "\x1b[0m";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let pretty = Boolean(process.stdout.isTTY);
let minLevel: Level = (process.env.LOG_LEVEL as Level) || "info";

export function configureLogger(opts: { pretty: boolean }): void {
  pretty = opts.pretty;
}

/** Keys whose values are never printed, even if passed by mistake. */
const REDACT = /secret|seed|private|password|token/i;
const big = (_k: string, x: unknown) =>
  typeof x === "bigint" ? x.toString() : x instanceof Uint8Array ? Buffer.from(x).toString("hex") : x;

function scrub(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = REDACT.test(k) ? "[REDACTED]" : v instanceof Error ? v.message : v;
  }
  return out;
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(component: string): Logger;
}

export function createLogger(component: string): Logger {
  const emit = (level: Level, msg: string, fields: Record<string, unknown> = {}) => {
    if (ORDER[level] < ORDER[minLevel]) return;
    const f = scrub(fields);
    const ts = new Date().toISOString();
    if (pretty) {
      const extra = Object.keys(f).length
        ? " " + Object.entries(f).map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v, big) : v}`).join(" ")
        : "";
      const line = `${COLORS[level]}${ts.slice(11, 19)} ${level.toUpperCase().padEnd(5)}${RESET} \x1b[35m[${component}]${RESET} ${msg}${extra}`;
      (level === "error" ? console.error : console.log)(line);
    } else {
      (level === "error" ? console.error : console.log)(JSON.stringify({ ts, level, component, msg, ...f }, big));
    }
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
    child: (c) => createLogger(`${component}:${c}`),
  };
}

export function setLogLevel(level: Level): void {
  minLevel = level;
}
