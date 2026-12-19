import {test,expect} from "bun:test";
import {parseBoardPath,boardConnection} from "../client/board-address";
test("board links select a direct socket and isolate browser origins and drafts",()=>{
 const host="http://engine.test:3077";
 const url=host+"/b/demo";
 expect(boardConnection(parseBoardPath(url,host)!)).toEqual({socket:"ws://engine.test:3077/v2/boards/demo/discussion",reviewScope:url});
 expect(parseBoardPath(url,"http://other")).toBeNull();
 for(const bad of ["file:///b/x",url+"#secret",url+"?x",host+"/b/a%2fb","http://user@host/b/x",host+"/boards/old"]) expect(parseBoardPath(bad)).toBeNull();
});
