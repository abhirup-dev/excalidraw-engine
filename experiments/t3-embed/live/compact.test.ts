import { test, expect } from "bun:test";
import { parseBoardPath } from "../../../client/board-address";
test("saved demos cannot reconnect using expired gateways", () => {
  expect(parseBoardPath("https://host/socket/lab#token")).toBeNull();
  expect(parseBoardPath("https://host/b/lab#token")).toBeNull();
  expect(parseBoardPath("http://omarchy:3077/b/lab")?.board).toBe("lab");
});
