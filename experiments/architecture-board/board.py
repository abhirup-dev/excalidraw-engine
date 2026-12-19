import json
ink='#212529';gray='#495057';blue='#1864ab';green='#087f5b';purple='#6741d9';orange='#c2410c';red='#c92a2a'
palette={blue:'#d0ebff',green:'#c3fae8',purple:'#e5dbff',orange:'#ffecce',red:'#ffe3e3',gray:'#f1f3f5'}
a=[]
def add(t,x,y,c,id=None,**kw):
 e=dict(id=id or f'arch-{N}-{len(a)}',type=t,x=X+x,y=Y+y,strokeColor=c,roughness=0,strokeWidth=2,**kw);a.append(e);return e
def txt(x,y,s,size=24,c=ink,id=None):return add('text',x,y,c,id,text=s,fontFamily='helvetica',fontSize=size)
def rect(x,y,w,h,c,fill=None,id=None):return add('rectangle',x,y,c,id,width=w,height=h,backgroundColor=fill or palette[c],fillStyle='solid')
def arrow(x,y,u,v,c=gray,both=False):
 e=add('arrow',x,y,c,points=[[0,0],[u-x,v-y]],width=abs(u-x),height=abs(v-y),endArrowhead='arrow')
 if both:e['startArrowhead']='arrow'
def line(x,y,u,v,c=gray):add('line',x,y,c,points=[[0,0],[u-x,v-y]],width=abs(u-x),height=abs(v-y))
def tile(x,y,w,h,c,title,sub='',id=None):
 rect(x,y,w,h,c,id=id);txt(x+18,y+15,title,27,c)
 if sub:txt(x+18,y+56,sub,22)
def start(n,title,subtitle,c=blue):
 global N,X,Y
 N=n;X=((n-1)%2)*1050;Y=((n-1)//2)*1070;a.clear()
 txt(0,0,f'{n:02}   {title}',40,c,'section-'+str(n));txt(0,62,subtitle,23,gray);line(0,114,946,114,c)
def end(note,c=blue):
 line(0,910,946,910,c);txt(0,932,note,21,c);json.dump(a,open(f'part{N}.json','w'))
start(1,'Inside Agent Boards','One editable Excalidraw scene, seen from a terminal, a Mac or a phone.')
tile(0,160,432,124,purple,'Agent','excalidraw canvas  →  local HTTP')
tile(515,160,430,124,blue,'Mac app + Herdr','Local WebSocket connections')
arrow(216,290,216,365,purple);arrow(730,290,730,365,blue,True)
tile(0,373,945,151,green,'Shared engine    /    Bun service on the board host','Applies edits, prepares geometry and sends changes to subscribers.\nThis board runs on the Mac. A VPS can host a separate engine.','engine')
arrow(216,531,216,597,green);arrow(730,531,730,597,blue,True)
tile(0,605,432,125,green,'Board file','.excalidraw + embedded media')
tile(515,605,430,125,blue,'Sharing gateway','Board token + secure socket')
arrow(730,736,730,794,blue,True)
tile(515,802,430,79,blue,'Android + web editor')
txt(0,803,'Start here',26,purple);txt(0,842,'Tap the title to jump to a section.',23)
end('Reading order   →   Follow each row from left to right. Sections 07 and 08 contain the audit.')
start(2,'What the agent actually uses','The skill teaches the workflow. The installed CLI calls a board-specific HTTP API.',purple)
tile(0,151,945,139,purple,'1    Choose a board','export EXCALIDRAW_BOARD=inside-agent-boards-1213\nexcalidraw canvas describe')
arrow(470,296,470,337,purple)
tile(0,344,945,139,blue,'2    Read one object','excalidraw canvas get engine\nGET  /b/inside-agent-boards-1213/api/elements/engine')
arrow(470,490,470,531,blue)
tile(0,538,945,139,green,'3    Change only the requested fields','excalidraw canvas update engine --set \'{"backgroundColor":"#c3fae8"}\'\nPUT  /b/inside-agent-boards-1213/api/elements/engine')
txt(0,730,'Other entry points',27,purple)
txt(0,784,'add  →  POST /api/elements/batch            share  →  mint an edit link in SQLite\ncamera focus  →  POST /api/camera         screenshot  →  POST /api/export/image',23)
end('The HTTP examples use a trusted loopback port, 3077. The shared link does not grant CLI access.',purple)
start(3,'What happens when you drag?','A phone edits locally. The server applies operations and publishes the new revision.',green)
for i,(name,c) in enumerate([('Editor',purple),('Gateway',blue),('Engine',green)]):
 x=110+i*360;rect(x-105,146,210,64,c);txt(x-65,161,name,27,c);line(x,211,x,732,c)
for i,(f,t,s,c) in enumerate([(0,1,'1   Token in first socket message',blue),(1,2,'2   Subscribe to one board',blue),(2,0,'3   Full scene + revision',green),(0,1,'4   Move a shape, send ops',purple),(1,2,'5   Check board and forward',blue),(2,0,'6   Patch to subscribers',green),(0,1,'7   Save a comment separately',orange)]):
 y=280+i*72;arrow(110+f*360,y,110+t*360,y,c);txt(127+min(f,t)*360,y-30,s,20,c)
txt(0,760,'What “Live” tells you',26,green)
txt(0,807,'The client has a scene and no reported pending change. It confirms edits from\nreturned state. There is no per-operation receipt proving the file reached disk.',23)
end('The long return arrows pass through the gateway. The editor never opens the engine’s REST port.',green)
start(4,'Which clients share what?','The same drawing can reach several interfaces. Their capabilities still differ.',blue)
for j,(name,c,body) in enumerate([
('Browser',blue,'React Excalidraw from the link’s host. Full editing,\nphone controls, contents and gateway comments.'),
('Android 1.6',blue,'Capacitor packages the same editor. A pasted HTTPS\nlink chooses the server. App links depend on the host.'),
('Agent Boards',purple,'Swift shell and WKWebView. A launch file selects a\nlocal port and board. Comments use separate storage.'),
('Herdr mod',green,'A custom renderer consumes prepared paths. It has\nits own interaction model and no mobile review sheet.'),
('T3 inline',orange,'A separate HTML demo with a snapshot fallback.\nLive editing needs a reachable, compatible gateway.')]):
 y=152+j*143;rect(0,y,248,107,c);txt(16,y+34,name,26,c);txt(276,y+18,body,23)
end('A VPS board and a Mac board with the same name are separate unless a bridge connects them.')
start(5,'Where the code lives','Local checkouts under ~/Codes/Personal  •  Git branches shown as inspected on 13 Dec.',purple)
for j,(name,branch,c,body) in enumerate([
('excalidraw-engine','abhirup/mobile-boards',green,'cli/ + skills/   →   agent commands and instructions\nsrc/board + src/sidecar   →   geometry, HTTP, sockets, disk\nclient/ + mobile/ + src/sharing   →   sync, UI, APK, links'),
('ExcalidrawZ','abhirup/agent-boards',purple,'abhirup-dev/ExcalidrawZ   •   fork of chocoford/ExcalidrawZ\nExcalidrawCore.swift   →   attach the editor to a local board\ntooling/build-agent-boards.sh   →   bundle sync and comments'),
('herdr-agent-diagram','abhirup/agent-boards',blue,'Remote repository   →   abhirup-dev/herdr-canvas-mod\nsrc/canvas-mod   →   Herdr UI and drawing tools\nsrc/sidecar/main.ts   →   start the engine with relay and pin support')]):
 y=146+j*250;rect(0,y,945,220,c);txt(20,y+18,name,30,c);txt(610,y+23,branch,21,c);txt(20,y+79,body,24)
end('The T3 demo lives outside those repositories in session scratch, under t3-embed/live/.',purple)
start(6,'What is actually running?','Source locations and deployed copies are not interchangeable. This is the Mac demo.',orange)
tile(0,147,945,137,purple,'ExcalidrawZ fork   →   Agent Boards.app','Installed at ~/Applications/Agent Boards.app   •   dev.abhirup.agentboards\nThe Debug build uses editor assets pinned to ExcalidrawZ 3.0.1, build 122.')
tile(0,316,945,142,green,'Herdr starts the shared engine   →   127.0.0.1:3077','The running process imports a vendored package from herdr-agent-diagram.\nThe CLI itself points to the engine checkout. They can drift independently.')
tile(0,487,945,142,blue,'Mobile gateway   →   127.0.0.1:9443','Tailscale Serve exposes HTTPS and WSS on the private network. The browser\nloads mobile/dist. The installed APK has its own bundled copy of that editor.')
tile(0,660,945,191,orange,'What to back up   →   two different stores','~/.local/state/herdr-draw/boards/   →   drawings, attachments, snapshots\n~/.local/state/agent-boards-mobile/links.sqlite   →   grants and reviews\nThe tiny files in ~/.local/share/herdr-draw/links/ only launch Mac boards.')
end('The OSI VPS was a temporary deployment. This link depends on the Mac, its gateway and its network.',orange)
start(7,'Audit  /  can someone rebuild it?','Verdict: the working system is ahead of what a clean checkout can reproduce.',red)
tile(0,145,945,151,red,'P0    Critical source is local only','The engine branch points to ece9ffa. Its mobile/, client/ and src/sharing/\ndirectories are untracked, including the Android project and shared sync logic.')
tile(0,325,945,151,red,'P0    The Mac build depends on local inputs','The fork has 156 unstaged deletions. Build scripts are untracked. Building\nrequires a sibling engine checkout and the exact upstream editor assets.')
tile(0,505,945,151,orange,'P1    Three ways to ship a fix','Herdr pins vendor/engine-d3faa342fe44.tgz, currently untracked. Mac copies\nscripts at build time. Web assets and installed APKs update separately.')
tile(0,685,945,151,orange,'P1    The live link has no read-only role','Anyone with network access and a valid invite can edit. CLI revocation affects\nall links for that board. Local HTTP callers do not need that invitation.')
end('Evidence: Git status, package manifests, running process paths and installed app files on 13 Dec.',red)
start(8,'Audit  /  using the system','Opus 5.5 exercised the CLI and web UI. Separate load tests used the OSI board.',purple)
txt(0,151,'Agent workflow',28,purple)
txt(0,201,'status, describe, get and screenshot worked. In the browser the reviewer\njumped 02 → 01, zoomed from 72% to 82% and panned without editing.',23)
txt(0,303,'Where the abstraction leaks',28,orange)
txt(0,359,'The first draft looked connected but the arrows lacked real bindings.\nHeadless screenshots also collapsed spaces. Validate IDs, relationships\nand actual client rendering, not just the exported picture.',23)
txt(0,502,'Cold load   /   2,402 elements, seven images',28,blue)
for y,w,c,name in [(571,680,orange,'5.56 MB   original'),(656,162,green,'1.32 MB   test')]:
 rect(0,y,w,55,c);txt(w+18,y+11,name,23,c)
txt(0,759,'A phone-sized Chromium test took 22.3 s to sync. Raising the timeout stopped\nretries. Removing Herdr drawing instructions cut bytes by 76% in isolation.\nThe new payload still needs a timed remote run on real devices.',22)
end('The contents title tracks the last jump, not the visible section. A manual pan can leave it stale.',purple)
start(9,'First  /  make releases repeatable','Do these before adding another platform. Each step has a concrete acceptance test.',green)
for j,(name,body) in enumerate([
('01   Capture the working baseline','Review untracked files and deletions. Exclude secrets and generated builds.\nProve a fresh clone builds the CLI, gateway, APK, Mac app and Herdr mod.'),
('02   Version the engine and wire format','Publish an immutable artifact with a checksum. Embed the engine revision\nin each build. Display client, server and protocol versions in status.'),
('03   Exercise one shared fixture in CI','Open one scene with text, images, layers, arrows and a comment. Drag,\nundo, disconnect, reconnect and compare state across client versions.'),
('04   Make recovery measurable','Back up both board files and SQLite. Restore onto a clean host. Confirm\nmedia, threads and snapshots return. Check what happens to old links.')]):
 y=144+j*187;tile(0,y,945,143,green if j<2 else blue,name,body)
 if j<3:arrow(463,y+146,463,y+184,green)
end('Release gate: another developer can rebuild, install and recover without borrowing this Mac.',green)
start(10,'Next  /  improve collaboration','Keep the shared scene model. Make the transport, access policy and UI independently testable.',blue)
for j,(name,body) in enumerate([
('Sharing','Issue separate view, comment and edit rights. Revoke one invite at a time.\nRedact URLs from tools and history. Authenticate local writers too.'),
('Sync','Acknowledge operations after durable save. Resume from a revision.\nStream images by ID and skip native paint instructions for web clients.'),
('Navigation','Store section IDs and bounds explicitly. Track the viewport after panning.\nTest toolbar insets, zoom and pinches on the actual Android device.'),
('Agent API','Return a graph of labels, bindings and sections. Support a dry run and\nrevision preconditions so a stale agent cannot overwrite a human edit.'),
('Platform parity','Let the Mac join an HTTPS invite and use the shared review store. Test\nclient feature negotiation before promising full cross-platform parity.')]):
 y=143+j*151;txt(0,y,name,26,blue);txt(0,y+43,body,23)
end('Success means two clients and an agent can reconnect without losing an edit or a discussion.',blue)
