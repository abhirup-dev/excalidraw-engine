import { Database } from "bun:sqlite";
import {createHash} from "node:crypto";
const db=new Database(process.env.HOME+'/.local/state/agent-boards-mobile/links.sqlite');
const u=new URL((await Bun.file('invite').text()).trim());
if(u.pathname!=='/boards/inside-agent-boards-1213')throw Error('board mismatch');
const hash=createHash('sha256').update(u.hash.slice(1)).digest('hex');
const r=db.query('DELETE FROM links WHERE board = ? AND hash = ?').run('inside-agent-boards-1213',hash);
console.log('review grants retired',r.changes);db.close();
