from pathlib import Path
p=Path("src/sharing/links.ts")
p.write_text(p.read_text().replace("mtpl-10440.tail5d69e.ts.net:9443","vps.tail5d69e.ts.net:9443"))
p=Path("src/sharing/gateway.ts")
s=p.read_text().replace('allowed.includes(req.headers.get("origin")!) &&','''(allowed.includes(req.headers.get("origin")!) || (board === "t3-lab-gp3tf96j" && req.headers.get("origin") === "null")) &&''').replace('live.add(ws);','console.log("authenticated", new Date().toISOString());live.add(ws);').replace('live.delete(ws);','if(ws.data.token) console.log("closed",new Date().toISOString());live.delete(ws);')
p.write_text(s)
