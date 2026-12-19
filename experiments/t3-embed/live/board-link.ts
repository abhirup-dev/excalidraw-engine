import { parseBoardPath } from "../../../client/board-address.ts";

export async function boardLink() {
  const link = parseBoardPath((await Bun.file("invite").text()).trim());
  if (!link) throw new Error("Expected a direct engine URL ending in /b/<board>. Old invitations have expired.");
  return link;
}
