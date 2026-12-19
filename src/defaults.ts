// Built-in defaults, dependency-free so browser bundles and the Herdr mod runtime can import them. Servers and the
// CLI read the effective values from src/config.ts (config file + env); these are only its fallbacks.
export const DEFAULT_PORT = 3077;
export const DEFAULT_GATEWAY_PORT = 9443;
/** Legacy share-gateway origin, used only when nothing is configured (retired with the gateway). */
export const DEFAULT_GATEWAY_ORIGIN = "https://mtpl-10440.tail5d69e.ts.net:9443";
