import { loadConfig } from "../config";

// Server configuration only (config gateway_origin / env AGENT_BOARDS_ORIGIN). Never derive it from request headers.
export function publicOrigin(value = loadConfig().gatewayOrigin) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.href !== url.origin + "/" || url.username || url.password)
    throw new Error("AGENT_BOARDS_ORIGIN must be an HTTPS origin");
  return url.origin;
}
