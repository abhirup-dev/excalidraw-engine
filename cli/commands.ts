import {
  blockStatusSchema,
  boardListSchema,
  receiptSchema,
  cameraSchema,
  diagramBlocksSchema,
  imageSchema,
  boardStatusSchema,
  boardElementsSchema,
} from "../src/board/response-schema.ts";
import { captureOptionsSchema, captureSchema } from "../src/board/capture-schema.ts";
import { parseScreenshotRegion, SCREENSHOT_MAX_SCALE } from "../src/board/render-schema.ts";
import { diagramBlockSchema } from "../src/protocol/blocks.ts";
import { boardOrigin, tailnet } from "../src/sidecar/tailnet.ts";
import { homedir } from "node:os";
import { encode } from "@toon-format/toon";
import { version } from "../package.json";
import { parseBoardPath } from "../client/board-address.ts";
import { isBoardId as isLocalBoardId } from "../src/protocol/elements.ts";
import { runtimeConfig, settings } from "../src/config.ts";
import { z } from "zod";
import { nonnegativeIntegerText, transactionId, epoch } from "../src/protocol/fields-schema.ts";
import { blockRequestBody, engineOrigin, jsonFields } from "./input.ts";
import { check, commands, help, local, parse, unscoped, Usage } from "./grammar.ts";
import { threadSchema } from "../src/protocol/comments.ts";
import { graphSummary } from "./graph.ts";

type Data = Record<string, unknown>;
async function writeImage(path: string, image: z.infer<typeof imageSchema>) {
  const bytes = image.format === "svg" ? image.data : Buffer.from(image.data, "base64");
  try {
    await Bun.write(path, bytes);
  } catch {
    throw new Error(`Cannot write ${path}. Choose a writable --out path.`);
  }
}
function number(value: string | undefined, key: string) {
  const parsed = nonnegativeIntegerText.safeParse(value);
  check(parsed.success, "Expected --" + key + " and a nonnegative integer");
  return parsed.data;
}
async function read(arg: string) {
  if (arg === "-") return Bun.stdin.text();
  if (arg.endsWith(".json") || arg.endsWith(".excalidraw")) return Bun.file(arg).text();
  return arg;
}
async function payload(cmd: string, pos: string[], o: Record<string, string>) {
  const b: Data = {};
  if (o["if-epoch"]) b.ifEpoch = epoch.parse(o["if-epoch"]);
  if (cmd === "reply" || cmd === "comment") {
    check(b.ifEpoch, "Supply --if-epoch E from board comments");
    return { ...b, [cmd === "reply" ? "thread" : "target"]: pos[0], text: pos[1] };
  }
  if (o["if-rev"]) b.ifRev = number(o["if-rev"], "if-rev");
  if (o.force) b.force = true;
  if (o["dry-run"]) b.dryRun = true;
  if (["clear", "import", "replace", "restore"].includes(cmd))
    check(
      o.force || (b.ifRev !== undefined && b.ifEpoch),
      "Supply --if-rev N and --if-epoch E from board describe, or --force",
    );
  if (cmd === "block") Object.assign(b, await blockRequestBody(pos, o));
  if (["snapshot", "restore"].includes(cmd)) b.name = pos[0];
  if (["delete", "update"].includes(cmd)) b.target = pos[0];
  if (commands[cmd]!.args.includes("JSON")) {
    let data: unknown;
    try {
      data = JSON.parse(await read(pos.at(-1)!));
    } catch {
      throw new Usage("Expected JSON, a readable JSON file or - for stdin");
    }
    const fields =
      cmd === "annotate" ? await (await import("./annotate.ts")).annotation(pos[0]!, data) : jsonFields(cmd, data);
    if (cmd === "camera") return fields;
    for (const [key, value] of Object.entries(fields)) b[key] ??= value;
  }
  check(!o.force || b.ifRev === undefined, "Use only one of --force and --if-rev");
  check(
    b.ifRev === undefined || (typeof b.ifEpoch === "string" && b.ifEpoch.length > 0),
    "Supply --if-epoch E with --if-rev N, or ifEpoch with ifRev in a transaction",
  );
  if (cmd === "screenshot" || cmd === "capture") {
    if (cmd === "capture") {
      if (o.ids !== undefined) b.elementIds = o.ids.split(",").map((id) => id.trim());
      if (o.group !== undefined) b.groupId = o.group;
      if (o["frame-id"] !== undefined) b.frameId = o["frame-id"];
      check(!o.format || o.out, "Supply --out FILE with --format");
      if (o.out) {
        check(o.out !== "-", "Supply --out FILE.png or FILE.svg");
        const ext = /\.(png|svg)$/i.exec(o.out)?.[1]?.toLowerCase();
        check(!ext || !o.format || ext === o.format, "Match --format to the --out filename");
        b.format = o.format ?? ext;
        check(b.format, "Use --out FILE.png or FILE.svg, or supply --format png or svg");
      }
    } else b.format = o.format ?? "png";
    check(!b.format || ["png", "svg"].includes(String(b.format)), "Use --format png or svg");
    if (o.theme !== undefined) {
      check(o.theme === "light" || o.theme === "dark", "Use --theme light or dark");
      b.theme = o.theme;
    }
    if (o.region !== undefined) {
      const region = parseScreenshotRegion(o.region);
      check(region, "Use --region x,y,w,h with finite coordinates and positive width and height");
      b.region = region;
    }
    if (o.scale !== undefined) {
      const scale = o.scale.trim() ? Number(o.scale) : Number.NaN;
      check(
        Number.isFinite(scale) && scale >= 1 && scale <= SCREENSHOT_MAX_SCALE,
        `Use --scale between 1 and ${SCREENSHOT_MAX_SCALE}`,
      );
      b.scale = scale;
    }
  }
  if (cmd === "capture") {
    const parsed = captureOptionsSchema.safeParse(b);
    if (!parsed.success) throw new Usage(parsed.error.issues[0]?.message ?? "Invalid capture options");
    return parsed.data;
  }
  if (commands[cmd]!.flags.includes("tx-id")) {
    b.id = o["tx-id"] ?? b.id ?? crypto.randomUUID();
    check(transactionId.safeParse(b.id).success, "Use a transaction ID of 1–128 characters");
  }
  return b;
}
function preview(value: unknown, command: string) {
  let shortened = false;
  const data = JSON.parse(
    JSON.stringify(value, (_, v) => {
      if (typeof v === "string" && v.length > 800) {
        shortened = true;
        return v.slice(0, 800) + "… (" + v.length + " characters total)";
      }
      return v;
    }),
  );
  return shortened ? { ...data, help: [command + " --full"] } : data;
}
async function operate(cmd: string, arg: string | undefined) {
  if (cmd === "restore-backup") {
    const { restore } = await import("../src/backup.ts");
    const result = await restore(arg!, runtimeConfig());
    return { file: arg, createdAt: result.manifest.createdAt };
  }
  if (cmd === "backup") {
    const { backup } = await import("../src/backup.ts");
    const m = backup(arg!, runtimeConfig());
    return { file: arg, createdAt: m.createdAt };
  }
  if (cmd === "doctor") {
    const { diagnose, gather, report } = await import("../src/daemon/doctor.ts");
    const checks = diagnose(await gather());
    return { ok: report(checks).ok, checks };
  }
  if (arg === "run") {
    (await import("../src/sidecar/main.ts")).startEngine();
    return new Promise<never>(() => {});
  }
  if (arg === "install") {
    const service = await import("../src/daemon/service.ts");
    const { logDir } = await import("../src/log/log.mjs");
    return { path: service.install(service.currentSpec(), logDir()), next: "board daemon start" };
  }
  check(
    arg === "start" || arg === "stop" || arg === "restart" || arg === "status",
    "Expected daemon install, run, start, stop, restart or status",
  );
  const service = await import("../src/daemon/service.ts");
  const r = service.control(arg);
  return { ok: r.status === 0, action: arg, detail: r.stdout || r.stderr };
}
export async function runBoard(args: string[]) {
  let json = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length).includes("--json");
  const print = (data: unknown) => console.log(json ? JSON.stringify(data) : encode(data));
  let hint = "board --help";
  let cmd = args.find((a) => Object.hasOwn(commands, a)) ?? "home";
  try {
    const parsed = parse(args);
    cmd = parsed.cmd;
    const { pos, opts: o } = parsed;
    json = !!o.json;
    if (o.help) {
      print(help(cmd));
      return 0;
    }
    if (cmd === "mermaid" || cmd === "render") {
      check(o.out, "Supply --out FILE or --out -");
      check(!(o.json && o.out === "-"), "Use a file output with --json");
      await (await import("./file-cli.ts")).runFile(cmd, pos[0]!, o, print);
      return 0;
    }
    if (cmd === "export-store") return await (await import("./export-store.ts")).exportFromStore(pos[0]!, pos[1]);
    if (local.has(cmd)) {
      const data = await operate(cmd, pos[0]);
      print(data);
      return "ok" in data && !data.ok ? 1 : 0;
    }
    const target = o.target ?? settings.target ?? "http://127.0.0.1:" + runtimeConfig().port;
    const link = parseBoardPath(target);
    if (link && o.board) check(link.board === o.board, "Board link conflicts with --board");
    const board = unscoped.has(cmd) ? undefined : (link?.board ?? o.board ?? settings.selectedBoard);
    if (!unscoped.has(cmd))
      check(
        board && isLocalBoardId(board),
        "Supply a board link as --target, --board ID or BOARD (1–64 path-safe characters)",
      );
    const origin = engineOrigin.safeParse(link ? new URL(link.url).origin : target);
    check(origin.success, "Use --target http://host:port");
    const url = origin.data;
    const host = url.origin;
    const scope = " --target " + host + (board ? " --board " + board : "");
    hint = board ? "board status" + scope : "board list" + scope;
    const fields = (o.fields ?? "id,elements,viewers").split(",");
    check(
      fields.every((f) => ["id", "elements", "viewers"].includes(f)),
      "Use --fields id,elements,viewers",
    );
    const query = new URLSearchParams();
    if (o.epoch) query.set("epoch", o.epoch);
    if (["changes", "wait"].includes(cmd) || o.since)
      query.set(cmd === "log" ? "after" : "since", String(number(o.since, "since")));
    if (o.timeout) {
      check(number(o.timeout, "timeout") <= 60000, "--timeout maximum is 60000");
      query.set("timeout", o.timeout);
    }
    const blockRead = cmd === "block" && ["list", "get", "source"].includes(pos[0]!);
    if (cmd === "get") query.set("id", pos[0]!);
    if (blockRead && pos[0] !== "list") query.set("target", pos[1]!);
    if (cmd === "link" || cmd === "open") {
      if (cmd === "open") {
        const launcher = process.platform === "darwin" ? "open" : "xdg-open";
        const binary = Bun.which(launcher);
        const result = binary && Bun.spawnSync([binary, host + "/b/" + board], { stdout: "ignore", stderr: "ignore" });
        if (!result || !result.success) throw Error("Could not launch a browser. Use board link" + scope);
      }
      if (o.share && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
        const health = await fetch(host + "/v2/health", { signal: AbortSignal.timeout(4000) });
        const advertised = z.object({ shareOrigin: engineOrigin }).safeParse(await health.json());
        if (!health.ok || !advertised.success) throw Error("Engine has no shareable address. Check board doctor.");
        print({ board, url: advertised.data.shareOrigin.origin + "/b/" + board });
        return 0;
      }
      const localShare = cmd === "link" && !o.target && !settings.target;
      const origin = localShare ? boardOrigin(runtimeConfig().port, runtimeConfig().publicOrigin, tailnet()) : host;
      print({ board, url: origin + "/b/" + board });
      return 0;
    }
    if (cmd === "export") query.set("portable", "1");
    const route = blockRead
      ? "blocks"
      : ((
          {
            annotate: "append",
            apply: "tx",
            restore: "restore-snapshot",
            unarchive: "restore",
            create: "",
            archive: "",
          } as Record<string, string>
        )[cmd] ?? cmd);
    const upload = cmd === "upload" ? Bun.file(pos[0]!) : undefined;
    if (upload) {
      check(await upload.exists(), "Image file does not exist");
      check(upload.type.startsWith("image/") && upload.size > 0, "Expected a nonempty image file");
    }
    const path = upload
      ? host + "/b/" + board + "/files"
      : host + "/v2/boards" + (board ? "/" + board + (route ? "/" + route : "") : "") + (query.size ? "?" + query : "");
    const method =
      cmd === "archive"
        ? "DELETE"
        : blockRead ||
            ["home", "list", "status", "describe", "comments", "get", "export", "changes", "wait", "log"].includes(cmd)
          ? "GET"
          : "POST";
    const body: Data | undefined = method === "POST" && !upload ? await payload(cmd, pos, o) : undefined;
    const actor = settings.actorName;
    check(/^[\x20-\x7e]{1,128}$/.test(actor), "Set AGENT_BOARDS_ACTOR to 1–128 printable ASCII characters");
    let res: Response;
    try {
      res = await fetch(path, {
        method,
        headers: {
          "content-type": upload?.type ?? "application/json",
          "x-client-id": "board-cli",
          "x-actor-name": actor,
        },
        body: upload ?? (body ? JSON.stringify(body) : undefined),
        signal: AbortSignal.timeout(Number(o.timeout ?? 30000) + 5000),
        redirect: "error",
      });
    } catch {
      const loopback = /^(localhost\.?|127\..+|\[::1\])$/i.test(url.hostname);
      const advice = loopback
        ? "Check the local service and configured port."
        : "Check the remote address and network connection to the engine.";
      print({
        code: "unreachable",
        message: "Could not reach the board engine at " + host + ". " + advice,
        help: loopback
          ? ["board doctor", "board daemon status", hint]
          : ["board list --target " + host, ...(board ? [hint] : [])],
      });
      return 1;
    }
    const raw: unknown = await res.json().catch(() => null);
    const invalid = () =>
      new Error(
        "Invalid engine response for " +
          cmd +
          (method === "GET" || cmd === "capture" ? "." : ". Outcome unknown. Inspect the board before retrying."),
      );
    const response = z.looseObject({}).safeParse(raw);
    if (!response.success) throw invalid();
    const data = response.data;
    if (!res.ok) {
      if (res.status === 404)
        hint = cmd === "capture" && data.error ? "board describe" + scope : "board list --target " + host;
      if (res.status === 409)
        hint =
          cmd === "block" && data.code === "conflict" && pos[1]
            ? "board block get " + pos[1] + scope
            : "board describe" + scope;
      print({
        code: data.code ?? "request_failed",
        message: data.message ?? data.error ?? res.statusText,
        rev: data.rev,
        epoch: data.epoch,
        help: [hint],
      });
      return 1;
    }
    if (upload) {
      const result = z
        .object({
          success: z.literal(true),
          fileId: z.string().min(1),
          hash: z.string().min(1),
          size: z.literal(upload.size),
          mime: z.string().startsWith("image/"),
        })
        .safeParse(data);
      if (!result.success || result.data.fileId !== result.data.hash) throw invalid();
      print({ board, ...result.data });
      return 0;
    }
    if (!board) {
      const list = boardListSchema.safeParse(data);
      if (!list.success) throw invalid();
      const rows = list.data.boards;
      print({
        ...(cmd === "home"
          ? {
              bin: process.argv[1]!.replace(homedir(), "~"),
              version,
              description: "Inspect and edit boards on a local or remote engine.",
              target: host,
            }
          : {}),
        total: rows.length,
        boards: rows.map((r) => Object.fromEntries(fields.map((f) => [f, r[f]]))),
        ...(rows.length ? {} : { message: "No active boards" }),
        archived: data.archived,
        help: [
          rows.length ? "board describe --board <id>" + scope : "board create --board <id>" + scope,
          "board --help",
        ],
      });
      return 0;
    }
    if (body?.id !== undefined) {
      const ack = receiptSchema.safeParse(data);
      if (!ack.success || ack.data.board !== board || ack.data.id !== body.id || !!ack.data.dryRun !== !!body.dryRun)
        throw invalid();
    }
    if (cmd === "log") {
      if (!z.object({ board: z.literal(board), entries: z.array(z.looseObject({})) }).safeParse(data).success)
        throw invalid();
    } else if (method === "GET" || cmd === "reply" || cmd === "comment") {
      if (!boardStatusSchema.safeParse(data).success || data.board !== board) throw invalid();
    }
    if (cmd === "comment" && (!z.uuid().safeParse(data.thread).success || !z.uuid().safeParse(data.message).success))
      throw invalid();
    if (cmd === "reply" && (data.thread !== pos[0] || !z.uuid().safeParse(data.message).success)) throw invalid();
    if (cmd === "camera" && !cameraSchema.safeParse(data).success) throw invalid();
    if (cmd === "create" && (data.id !== board || !boardStatusSchema.safeParse({ ...data, board: data.id }).success))
      throw invalid();
    if ((cmd === "archive" || cmd === "unarchive") && (data.id !== board || data.archived !== (cmd === "archive")))
      throw invalid();
    if (
      cmd === "describe" &&
      !boardStatusSchema
        .extend({
          elements: boardElementsSchema,
          comments: z.array(threadSchema),
          blocks: z.array(z.looseObject({ id: z.string(), members: z.array(z.string()) })),
        })
        .safeParse(data).success
    )
      throw invalid();
    if (cmd === "capture") {
      const parsed = captureSchema.safeParse(data);
      if (!parsed.success || parsed.data.board !== board) throw invalid();
      const { count, bounds, findings, image, rev, epoch } = parsed.data;
      if ((count && o.out && !image) || (image && (!count || !o.out || image.format !== body?.format))) throw invalid();
      if (image && o.out) await writeImage(o.out, image);
      const shown = o.full ? findings : findings.slice(0, 8);
      const filter = ["ids", "frame-id", "group", "region"]
        .map((k) => (o[k] ? " --" + k + " " + Bun.$.escape(o[k]!) : ""))
        .join("");
      print({
        board,
        rev,
        epoch,
        count,
        bounds,
        status: !count ? "empty" : findings.length ? "review" : "clear",
        ...(image ? { file: o.out, width: image.width, height: image.height, warnings: image.warnings ?? [] } : {}),
        totalFindings: findings.length,
        findings: shown,
        ...(!count
          ? { help: ["No elements in scope. No file written.", "board describe" + scope] }
          : shown.length < findings.length
            ? { help: ["board capture" + scope + filter + " --full"] }
            : {}),
      });
      return (!count && o.out) || (o.strict && (!count || findings.length)) ? 1 : 0;
    }
    if (cmd === "screenshot") {
      const result = imageSchema.safeParse(data);
      if (!result.success || data.format !== body?.format) throw invalid();
      if (!o.out) {
        print(data);
        return 0;
      }
      await writeImage(o.out, result.data);
      const warnings = Array.isArray(data.warnings) && data.warnings.length ? { warnings: data.warnings } : {};
      print({ file: o.out, width: data.width, height: data.height, ...warnings });
      return 0;
    }
    if (cmd === "block" && !blockRead && !data.duplicate) {
      if (pos[0] === "put") {
        if (!blockStatusSchema.safeParse(data.status).success) throw invalid();
        const block = diagramBlockSchema.safeParse(data.block);
        if (!block.success || block.data.id !== pos[1]) throw invalid();
      } else if (pos[0] === "move") {
        const block = diagramBlockSchema.safeParse(data.block);
        if (!block.success || block.data.id !== pos[1]) throw invalid();
      } else if (!z.literal(pos[0] === "detach").safeParse(data.detached).success) {
        throw invalid();
      }
    }
    if (body?.id !== undefined && !data.dryRun) {
      print({
        board,
        rev: data.rev,
        epoch: data.epoch,
        tx: data.id,
        touched: data.touched,
        duplicate: data.duplicate ?? false,
        warnings: data.warnings,
        ...(cmd === "block"
          ? {
              ...(data.status !== undefined ? { status: data.status } : {}),
              ...(data.block !== undefined ? { block: data.block } : {}),
              ...(data.detached !== undefined ? { detached: data.detached } : {}),
            }
          : {}),
      });
      return 0;
    }
    const rerun =
      [
        "board",
        cmd,
        ...pos.map((p) => "'" + p.replaceAll("'", "'\\''") + "'"),
        ...(o.epoch ? ["--epoch", o.epoch] : []),
        ...(o.since ? ["--since", o.since] : []),
      ].join(" ") + scope;
    if (blockRead) {
      if (pos[0] === "list") {
        const parsed = diagramBlocksSchema.safeParse(data.blocks);
        if (!parsed.success) throw invalid();
        if (o.json || o.full) {
          print(data);
          return 0;
        }
        const blocks = parsed.data;
        print({
          board,
          rev: data.rev,
          epoch: data.epoch,
          total: blocks.length,
          blocks: blocks.map((b) => ({ id: b.id, x: b.x, y: b.y, elements: b.members.length })),
          help: blocks.length
            ? [rerun + " --full", "board block get <id>" + scope, "board block source <id>" + scope]
            : ["No blocks on this board"],
        });
        return 0;
      }
      const parsed = diagramBlockSchema.safeParse(data.block);
      if (!parsed.success || parsed.data.id !== pos[1]) throw invalid();
      if (pos[0] === "source") {
        if (o.json) print({ board, rev: data.rev, epoch: data.epoch, id: parsed.data.id, source: parsed.data.source });
        else process.stdout.write(parsed.data.source);
        return 0;
      }
      print(o.json || o.full ? data : preview(data, rerun));
      return 0;
    }
    if (cmd === "block") {
      print(data);
      return 0;
    }
    if (cmd === "comments") {
      const parsed = z.array(threadSchema).safeParse(data.comments);
      if (!parsed.success) throw invalid();
      if (o.json || o.full) {
        print(data);
        return 0;
      }
      const threads = parsed.data;
      print({
        board,
        rev: data.rev,
        epoch: data.epoch,
        total: threads.length,
        comments: threads.slice(0, 30).map((t) => ({
          id: t.id,
          resolved: t.resolved,
          messages: t.messages.length,
          latest: t.messages.at(-1)!.text.slice(0, 160),
        })),
        help: threads.length
          ? [rerun + " --full", "board reply <thread> <text> --if-epoch " + data.epoch + scope]
          : ["No comments on this board", "board comment <id> <text> --if-epoch " + data.epoch + scope],
      });
      return 0;
    }
    if (!o.json && !o.full && (cmd === "changes" || cmd === "wait")) {
      const change = z
        .object({
          elements: z.array(z.object({ id: z.string(), type: z.string(), isDeleted: z.boolean().optional() })),
          blocks: z.array(z.unknown()),
          comments: z.array(z.unknown()),
          files: z.record(z.string(), z.unknown()),
        })
        .safeParse(data);
      if (!change.success) throw invalid();
      const { elements, blocks, files, comments } = change.data;
      print({
        board,
        rev: data.rev,
        epoch: data.epoch,
        timedOut: data.timedOut,
        changed: elements.length,
        blocks: blocks.length,
        files: Object.keys(files).length,
        comments: comments.length,
        elements: elements.slice(0, 50).map((e) => ({ id: e.id, type: e.type, deleted: !!e.isDeleted })),
        help: [rerun + " --full"],
      });
      return 0;
    }
    if (cmd === "log" && !o.json && !o.full) {
      const entries = z.array(z.looseObject({ summary: z.unknown() })).parse(data.entries);
      print({
        board,
        total: entries.length,
        entries: entries
          .slice(0, 50)
          .map((e) => ({ ...e, actor: JSON.stringify(e.actor), summary: JSON.stringify(e.summary) })),
        help: [rerun + " --full"],
      });
      return 0;
    }
    if (cmd === "describe" && !o.json && !o.full) {
      print(graphSummary(data as Parameters<typeof graphSummary>[0], rerun));
      return 0;
    }
    print(o.json || o.full || !commands[cmd]!.flags.includes("full") ? data : preview(data, rerun));
    return 0;
  } catch (e) {
    const usage = e instanceof Usage || e instanceof z.ZodError;
    print({
      code: usage ? "usage" : "runtime",
      message: e instanceof z.ZodError ? z.prettifyError(e) : e instanceof Error ? e.message : String(e),
      help: [usage ? help(cmd).usage : hint],
    });
    return usage ? 2 : 1;
  }
}
