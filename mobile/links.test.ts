import { test, expect } from "bun:test";
import { parseNativeLink, parseLink, origin, boardConnection } from "../src/sharing/links";
import { publicOrigin } from "../src/sharing/public-origin";

const suffix = "/boards/demo#" + "a".repeat(43);
const remote = "https://boards.example.org:9443";
test("Android selects the invite server, while browsers stay same-origin", () => {
  expect(parseLink(remote + suffix, origin)).toBeNull();
  const link = parseNativeLink(remote + suffix)!;
  expect(link).toEqual(parseLink(remote + suffix, remote)!);
  const dest = boardConnection(link);
  expect(dest.socket).toBe("wss://boards.example.org:9443/socket/demo");
  expect(dest.reviewScope).not.toEqual(boardConnection(parseNativeLink(origin + suffix)!).reviewScope);
  expect(boardConnection(parseNativeLink(origin + suffix)!).reviewScope).toBe("demo");
  expect(publicOrigin(remote)).toBe(remote);
});
test("rejects unsafe or malformed native links and server settings", () => {
  for (const base of ["http://bad.example","https://name@bad.example","file:///tmp","https://bad.example/path"]) {
    expect(parseNativeLink(base + suffix)).toBeNull();
    expect(() => publicOrigin(base)).toThrow();
  }
  for (const path of [suffix + "x", suffix.replace("#","?q#"), suffix.replace("demo","a%2fb")])
    expect(parseNativeLink(remote + path)).toBeNull();
});
