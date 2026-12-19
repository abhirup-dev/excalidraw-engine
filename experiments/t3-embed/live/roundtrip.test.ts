import {test,expect} from "bun:test";
import {chromium} from "playwright";
test('private VPS editor',async()=>{
const browser=await chromium.launch({executablePath:process.env.HOME+"/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell"});
try{
const page=await browser.newPage();
page.on("pageerror",e=>console.log(e.message.slice(0,120)));
await page.setContent('<iframe sandbox="allow-scripts allow-forms allow-popups allow-downloads" width="728" height="570"></iframe>');
const load=async()=>{
await page.evaluate(html=>document.querySelector("iframe").srcdoc=html,await Bun.file("board.html").text());
const f=page.frames()[1];
await f.waitForFunction(()=>window.lastStatus?.phase==='synced',null,{timeout:90000}).catch(async e=>{console.log(await f.evaluate(()=>window.lastStatus));throw e});
expect(await f.evaluate(()=>window.origin)).toBe('null');
return f;
};
let f=await load();
const base='http://127.0.0.1:19847/b/t3-lab-gp3tf96j';
const x=await f.evaluate(()=>window.reviewEditor.getSceneElements().find(e=>e.id==='client').x)+12;
const color=await f.evaluate(()=>window.reviewEditor.getSceneElements().find(e=>e.id==='vps').backgroundColor)==='#ffec99'?'#d0bfff':'#ffec99';
const proc=Bun.spawn(['bun','src/board/cli.ts','update','vps','--set',JSON.stringify({backgroundColor:color})],{cwd:process.env.HOME+'/Codes/Personal/excalidraw-engine',env:{...process.env,EXPRESS_SERVER_URL:base}});
expect(await proc.exited).toBe(0);
await f.waitForFunction(c=>window.reviewEditor.getSceneElements().find(e=>e.id==='vps').backgroundColor===c,color);
console.log("Agent to iframe OK");
await f.evaluate(x=>window.reviewEditor.mutateElement(window.reviewEditor.getSceneElements().find(e=>e.id==='client'),{x}),x);
for(let n=0;n<40;n++){if((await (await fetch(base+'/api/elements/client')).json()).element.x===x)break;await Bun.sleep(150)}
expect((await (await fetch(base+'/api/elements/client')).json()).element.x).toBe(x);
console.log("iframe to agent OK",x);
await page.evaluate(()=>document.querySelector("iframe").srcdoc="");await page.waitForTimeout(300);
f=await load();
expect(await f.evaluate(()=>window.reviewEditor.getSceneElements().find(e=>e.id==='client').x)).toBe(x);
console.log("reload",await f.evaluate(()=>window.lastStatus.rev));
const mobile=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
await mobile.goto((await Bun.file('invite').text()).trim(),{waitUntil:'commit'});
await mobile.waitForFunction(()=>document.querySelector('#status')?.textContent.includes('Live'),null,{timeout:90000});
console.log("mobile browser Live");
}finally{await browser.close()}
},110000)
