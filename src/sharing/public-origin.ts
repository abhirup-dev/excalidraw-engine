import { origin } from "./links";

// Server configuration only. Never derive the public host from incoming headers.
export function publicOrigin(value = process.env.AGENT_BOARDS_ORIGIN ?? origin) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.href !== url.origin + "/" || url.username || url.password)
    throw new Error("AGENT_BOARDS_ORIGIN must be an HTTPS origin");
  return url.origin;
}
