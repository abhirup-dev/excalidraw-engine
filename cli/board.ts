#!/usr/bin/env bun
import { version } from "../package.json";
const args = process.argv.slice(2);
if (args.length === 1 && ["-v", "-V", "--version"].includes(args[0]!)) console.log(version);
else process.exitCode = await (await import("./commands.ts")).runBoard(args);
