/** Compress only for clients explicitly offering gzip with a nonzero quality. */
export function acceptsGzip(headers: Headers) {
  return headers.get("accept-encoding")?.split(",").some((token) =>
    /^gzip(?:\s*;\s*q=(?:1(?:\.0*)?|0?\.\d*[1-9]\d*))?$/i.test(token.trim()),
  ) ?? false;
}
