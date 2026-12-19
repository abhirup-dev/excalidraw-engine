p='atlas-build.ts'
s=open(p).read().replace('v*4.94','v*6.8')
options=s[s.index('<option'):s.index('</select>')]
s=s[:s.index('#mount canvas')] + '''${await Bun.file("embed.css").text()}
</style></head><body>
<div id="stage">
  <div id="mount" inert></div><div id="wait"></div>
  <div id="tools">
    <label><span id="dot"></span><select id="jump" aria-label="Jump to diagram">'''+options+'''</select><svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></label>
    <button id="mode" hidden>Edit</button>
    <details><summary aria-label="Board options"><svg viewBox="0 0 24 24" style="stroke-width:4"><path d="M4 12h.01M12 12h.01M20 12h.01"/></svg></summary>
      <div id="options"><span role="status" id="state">Connecting…</span><button id="fit">Fit whole board</button><button id="save">Export drawing</button></div>
    </details>
  </div>
</div>''' + s[s.index('<script type="application/json"'):]
open(p,'w').write(s)
p='canvas-touch.ts'
s=open(p).read().replace('const label = pan()',"""document.querySelector('#mount')?.classList.toggle('pan', pan());
    const label = pan()""")
open(p,'w').write(s)
p='atlas.tsx'
s=open(p).read().replace('const jump=document',"""const menu=document.querySelector('details')!;
document.addEventListener('pointerdown',e=>{if(!menu.contains(e.target as Node))menu.open=false},true);
menu.addEventListener('click',e=>{if(e.target instanceof HTMLButtonElement)menu.open=false});
document.addEventListener('keydown',e=>{if(e.key==='Escape')menu.open=false});
const jump=document""").replace('const z=Math.max(.1,Math.min((w-24)/(n<0?4500:1270),(h-(fallback?30:125))/(n<0?3800:835)));','''const editing=!fallback && !el.classList.contains("pan");
 const z=Math.max(.1,Math.min((w-16)/(n<0?4500:1270),(h-(editing?156:88))/(n<0?3800:835)));
 const cy=n<0?h/2:Math.min(h/2+(editing?-14:21), (editing?76:68)+410*z);''').replace('(h/2-(fallback?0:14))/z-y','cy/z-y')
s=s.replace('  startSync({','  let previousView;\n  startSync({').replace('zoomToFit:go','''zoomToFit:()=>{if(previousView)api.updateScene({appState:previousView,captureUpdate:"NEVER"});else go()}''').replace('if(fallback){fallback.unmount();','''if(fallback){
        if(reader){const {scrollX,scrollY,zoom}=reader.getAppState();previousView={scrollX,scrollY,zoom}}
        fallback.unmount();''').replace('window.lastStatus=s;', '''document.querySelector('#dot').style.background=live&&!s.pending?'var(--success,#36b68a)':'var(--warning,#df9f32)';
      window.lastStatus=s;''').replace('· ','').replace("state.textContent='Saved snapshot';","state.textContent='Saved snapshot';document.querySelector('#dot').style.background='var(--muted-foreground,#999)';")
open(p,'w').write(s)
