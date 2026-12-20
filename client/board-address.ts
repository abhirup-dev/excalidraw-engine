import {isBoardId as isLocalBoardId} from "../src/protocol/elements.ts";

/** Browsers stay on the origin serving the editor. Bundled clients supply an explicit URL. */
export function parseBoardPath(raw:string,trusted?:string){
 try{
 const u=new URL(raw);
 if(!["http:","https:"].includes(u.protocol)|| (trusted!==undefined && u.origin!==trusted)||u.username||u.password||u.hash||u.search)return null;
 const match=/^\/b\/([^/]+)\/?$/.exec(u.pathname);
 const board=decodeURIComponent(match?.[1]??"");
 if(!isLocalBoardId(board))return null;
 return {board,url:u.origin+"/b/"+board};
 }catch{return null;}
}
export function boardConnection(link:{board:string;url:string}){
 const base=new URL(link.url).origin;
 return {socket:base.replace(/^http/,"ws")+"/v2/boards/"+link.board+"/discussion",reviewScope:link.url};
}
