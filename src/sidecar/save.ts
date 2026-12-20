// Autosaved boards are readable Excalidraw scenes. A separate field preserves the original editable board.
import fs from "node:fs";
import path from "node:path";
import { attachFiles, collectFiles } from "../core/media.ts";
import { savedSceneEnvelopeSchema } from "../core/scene-schema.ts";
import { sceneFile } from "../board/scene-file.ts";
import {
  type BoardElement,
  type BoardState,
  type DiagramBlock,
  readBoardState,
  type Snapshot,
} from "../board/store.ts";
import { isBoardId as isLocalBoardId } from "../protocol/elements.ts";
import { loadConfig, runtimeConfig } from "../config.ts";
import { logger } from "../log/log.mjs";

const debug = logger("sidecar").debug;
const suffix = ".excalidraw";

/** Where boards are saved: config boards_dir / env HERDR_DRAW_BOARDS, default <state_dir>/boards. */
export const boardsDir = (env?: NodeJS.ProcessEnv): string => (env ? loadConfig(env) : runtimeConfig()).boardsDir;

type Log = (msg: string) => void;
interface SceneExtras {
  readonly appState?: object;
  readonly files?: object;
}

export type Rejection = { reason: string; element?: unknown; fileId?: string; file?: unknown };
export interface SavedBoard extends BoardState {
  readonly extras: SceneExtras;
}

interface Pending {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly state: () => SavedBoard;
}

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Coalesce edits into atomic writes on a per-board timer, even while edits keep arriving. */
export class BoardSaver {
  readonly #pending = new Map<string, Pending>();
  readonly #counts = new Map<string, { stamp: string; elements: number }>();

  constructor(
    private readonly dir: string = boardsDir(),
    private readonly log: Log = () => {},
    private readonly delayMs = 1000,
  ) {}

  schedule(board: string, state: () => SavedBoard): void {
    if (this.#pending.has(board)) return;
    this.#pending.set(board, { state, timer: setTimeout(() => this.#flushBoard(board), this.delayMs) });
  }

  flush(): void {
    for (const board of this.#pending.keys()) this.#flushBoard(board);
  }

  #flushBoard(board: string): void {
    const pending = this.#pending.get(board);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(board);
    const { elements, blocks, snapshots, extras } = pending.state();
    this.write(board, elements, blocks, { snapshots, extras });
  }

  has(board: string) {
    return isLocalBoardId(board) && fs.existsSync(this.#file(board));
  }

  #file(board: string): string {
    if (!isLocalBoardId(board)) throw new Error(`Invalid board ID "${board}"`);
    return path.join(this.dir, board + suffix);
  }

  #existing(file: string): fs.Stats | undefined {
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isFile()) throw new Error("Expected a regular scene file");
    // On a case-insensitive filesystem another spelling can resolve to an existing board.
    if (!fs.readdirSync(this.dir).includes(path.basename(file)))
      throw new Error("Board ID differs in case from an existing scene file");
    return info;
  }

  load(board: string, rejected?: Rejection[]): SavedBoard | undefined {
    const file = this.#file(board);
    try {
      if (!this.#existing(file)) return;
      const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      const envelope = savedSceneEnvelopeSchema.safeParse(parsed);
      if (!envelope.success) {
        if (envelope.error.issues[0]?.path[0] === "herdrDraw") throw new Error("Invalid herdrDraw scene metadata");
        throw new Error("Expected an Excalidraw scene (version 2)");
      }
      // Read from the parsed JSON value directly so scene elements and files are not copied.
      const data = parsed as {
        elements: unknown[];
        appState?: unknown;
        files?: unknown;
        herdrDraw?: { rawElements?: unknown; blocks?: unknown; snapshots?: unknown };
      };
      const state = data.herdrDraw;
      let raw = state?.rawElements === undefined ? data.elements : state.rawElements;
      if (rejected && Array.isArray(raw)) {
        const seen = new Set<string>();
        raw = raw.filter((element) => {
          try {
            readBoardState([element], [], []);
            if (seen.has(element.id)) throw Error("Duplicate saved element ID");
            seen.add(element.id);
            return true;
          } catch (error) {
            rejected.push({
              element,
              reason: String(error),
              file: data.files && isRecord(data.files) ? data.files[element?.fileId] : undefined,
            });
            return false;
          }
        });
      }
      return {
        ...readBoardState(Array.isArray(raw) ? attachFiles(raw, data.files) : raw, state?.blocks, state?.snapshots),
        extras: {
          ...(isRecord(data.appState) ? { appState: data.appState } : {}),
          ...(isRecord(data.files) ? { files: data.files } : {}),
        },
      };
    } catch (err) {
      throw new Error(`Could not load saved board "${board}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Get counts without making saved boards live or preparing their scenes. */
  list(live: ReadonlySet<string>): { id: string; elements: number; viewers: number }[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch (error) {
      if (!isMissing(error)) this.log(`listing saved boards failed: ${String(error)}`);
      return [];
    }
    const boards = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(suffix)) continue;
      const id = entry.name.slice(0, -suffix.length);
      if (!isLocalBoardId(id) || live.has(id)) continue;
      try {
        const stat = fs.statSync(this.#file(id));
        const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
        let count = this.#counts.get(id);
        if (count?.stamp !== stamp) {
          const state = this.load(id);
          if (!state) continue;
          count = { stamp, elements: state.elements.length };
          this.#counts.set(id, count);
        }
        boards.push({ id, elements: count.elements, viewers: 0 });
      } catch (error) {
        this.log(String(error));
      }
    }
    return boards;
  }

  write(
    board: string,
    elements: readonly BoardElement[],
    blocks: readonly DiagramBlock[] = [],
    { snapshots = [], extras }: { snapshots?: readonly Snapshot[]; extras?: SceneExtras } = {},
  ): void {
    let tmp: string | undefined;
    try {
      const file = this.#file(board);
      fs.mkdirSync(this.dir, { recursive: true });
      this.#existing(file);
      const data = {
        ...sceneFile(elements, blocks),
        ...extras,
        ...(extras?.files ? { files: { ...extras.files, ...collectFiles(elements) } } : {}),
        herdrDraw: {
          rawElements: elements,
          ...(blocks.length ? { blocks } : {}),
          ...(snapshots.length ? { snapshots } : {}),
        },
      };
      const candidate = `${file}.${crypto.randomUUID()}.tmp`;
      const fd = fs.openSync(candidate, "wx", 0o600);
      tmp = candidate;
      try {
        fs.writeFileSync(fd, JSON.stringify(data, null, 2));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, file);
      tmp = undefined;
      this.#counts.delete(board);
      debug(`saved board ${board}: ${elements.length} element(s) -> ${file}`);
    } catch (error) {
      this.log(`saving board ${board} failed: ${String(error)}`);
    } finally {
      if (tmp) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch (error) {
          this.log(`removing temporary file for board ${board} failed: ${String(error)}`);
        }
      }
    }
  }
}

export function writeRejected(dir: string, board: string, items: Rejection[]) {
  if (!items.length) return;
  if (!isLocalBoardId(board)) throw Error("Invalid board id");
  const folder = path.join(dir, "rejected");
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, board + ".json");
  const temp = file + "." + crypto.randomUUID();
  fs.writeFileSync(temp, JSON.stringify({ board, rejected: items }, null, 2), { mode: 0o600, flag: "wx" });
  fs.renameSync(temp, file);
}
