import {test,expect} from "bun:test";
import {parseBoardPath,boardConnection} from "../client/board-address";
test("board links select a direct socket and isolate browser origins and drafts",()=>{
 const host="http://engine.test:3077";
 const url=host+"/b/demo";
 expect(boardConnection(parseBoardPath(url,host)!)).toEqual({socket:"ws://engine.test:3077/v2/boards/demo/discussion",reviewScope:url});
 expect(parseBoardPath(url,"http://other")).toBeNull();
 for(const bad of ["file:///b/x",url+"#secret",url+"?x",host+"/b/a%2fb","http://user@host/b/x",host+"/boards/old"]) expect(parseBoardPath(bad)).toBeNull();
});

import { requiresBrowser } from "./board-history";

test("Android direct HTTP access stays within this build's network policy", () => {
  const link = (host: string) => `http://${host}:3077/b/demo`;
  const suffix = ["example.ts.net"];
  expect(requiresBrowser(link("machine.example.ts.net"), ["ts.net"])).toBe(false);
  for (const host of ["ts.net", "example.ts.net", "machine.example.ts.net.test", "10.0.2.2"]) {
    expect(requiresBrowser(link(host), ["ts.net"])).toBe(true);
  }
  expect(requiresBrowser(link("machine.example.ts.net"), suffix)).toBe(false);
  expect(requiresBrowser(link("machine.example.ts.net"), [])).toBe(true);
  expect(requiresBrowser("https://other.test/b/demo", [])).toBe(false);
  for (const host of ["otherexample.ts.net", "example.ts.net.test", "machine", "10.0.2.2", "100.64.1.2"]) {
    expect(requiresBrowser(link(host), suffix)).toBe(true);
  }
  expect(requiresBrowser(link("10.0.2.2"), [...suffix, "10.0.2.2"])).toBe(false);
});
