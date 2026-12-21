// herdr-draw's logs: one file per component per machine, so a problem can be traced across the CLI, the sidecar,
// the bridge and the other machine (`herdr-draw logs`, `herdr-draw logs --machine vpsme`).
//   $AGENT_BOARDS_LOGS_DIR, default ${XDG_STATE_HOME:-~/.local/state}/herdr-draw/logs/<component>.log
// Debug lines are on by default while herdr-draw is young; AGENT_BOARDS_DEBUG=0 turns them off.
// Plain JS (with JSDoc types) so the Node/Bun CLI and the Bun sidecar share it. The mods log on their own: their
// runtime has no fs append (src/canvas-mod/log.ts, mods/*).
import fs from "node:fs";

import path from "node:path";
import { loggingDirectory, settings } from "../config.ts";

/** Debug logging, on unless AGENT_BOARDS_DEBUG=0. shortcut: on by default for now; flip the default once stable. */
export const DEBUG = settings.debug;
const MAX_BYTES = 5 << 20;

/** Config logs_dir / env AGENT_BOARDS_LOGS_DIR, default <state_dir>/logs. */
export const logDir = loggingDirectory;

/**
 * @typedef {((msg: string | Record<string,unknown>) => void) & { debug: (msg: string) => void, file: string }} Logger
 */

/** @type {Map<string, Logger>} */
const loggers = new Map();

/**
 * A component's logger: `log(msg)` always writes, `log.debug(msg)` only when DEBUG. Never throws.
 * @param {string} component
 * @returns {Logger}
 */
export function logger(component) {
  const existing = loggers.get(component);
  if (existing) return existing;
  const file = path.join(logDir(), `${component}.log`);
  let size = 0;
  let ready = false;
  /** @param {string} level @param {string | Record<string,unknown>} msg */
  const write = (level, msg) => {
    try {
      const line =
        JSON.stringify({
          time: new Date().toISOString(),
          level,
          component,
          pid: process.pid,
          ...(typeof msg === "string" ? { message: msg } : msg),
        }) + "\n";
      if (component === "sidecar" && settings.journal) process.stderr.write(line);
      if (!ready) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
        ready = true;
      }
      if (size >= MAX_BYTES) {
        fs.renameSync(file, file + ".1");
        size = 0;
      }
      fs.appendFileSync(file, line);
      size += Buffer.byteLength(line);
    } catch {
      // logging must never break the program
    }
  };
  const log = /** @type {Logger} */ ((msg) => write("info", msg));
  log.debug = (msg) => {
    if (DEBUG) write("debug", msg);
  };
  log.file = file;
  loggers.set(component, log);
  return log;
}

/** Short, single-line form of a value for a log line. @param {unknown} v @param {number} [max] */
export const brief = (v, max = 300) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s === undefined ? String(v) : s.length > max ? `${s.slice(0, max)}…(${s.length})` : s;
};
