import { shareBoard } from "../src/sharing/share";
const [board, action] = process.argv.slice(2);
if (!board || (action && action !== "--revoke")) throw Error("Usage: bun share.ts BOARD [--revoke]");
console.log(await shareBoard(board, action === "--revoke"));
