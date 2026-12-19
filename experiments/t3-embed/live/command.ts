import { boardLink } from "./board-link";
import { runBoard } from "../../../cli/commands";
const { board, url } = await boardLink();
const [verb, ...args] = Bun.argv.slice(2);
if (verb !== "camera" && verb !== "add") throw new Error("Expected camera or add");
const data =
  verb === "add"
    ? args[0]
    : JSON.stringify({
        action: args[0],
        duration: 600,
        padding: 35,
        ...(args[0] === "focus"
          ? { ids: args.slice(1) }
          : args[0] === "zoom"
            ? { zoom: Number(args[1]) }
            : args[0] === "fit"
              ? {}
              : { x: Number(args[1]), y: Number(args[2]) }),
      });
if (!data) throw new Error("Expected a JSON file");
process.exitCode = await runBoard([verb, data, "--board", board, "--target", new URL(url).origin, "--json"]);
