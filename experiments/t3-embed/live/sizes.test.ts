import {test,expect} from "bun:test";
import {chromium} from "playwright";
const executablePath=process.env.HOME+"/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell";
test("embedded canvas adapts to portrait, landscape and tablet screens",async()=>{
const browser=await chromium.launch({executablePath});
try{
const p=await browser.newPage({hasTouch:true,isMobile:true,viewport:{width:390,height:844}});
await p.routeWebSocket(/.*/,()=>{});
await p.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0"><iframe sandbox="allow-scripts allow-forms allow-popups allow-downloads" width="100%" height="612" style="border:none"></iframe>');
await p.evaluate(html=>document.querySelector("iframe").srcdoc=html,await Bun.file('atlas.html').text());
const f=p.frames()[1];await f.waitForSelector('#wait canvas.interactive');
for(const [width,height] of [[390,844],[320,660],[844,390],[820,1180],[412,915]]){
await p.setViewportSize({width,height});await p.waitForTimeout(300);
const result=await f.evaluate(()=>[screen.height,document.querySelector('#stage').clientHeight,document.documentElement.scrollWidth]);
console.log(width,height,result);expect(result[1]).toBe(Math.min(612,Math.round(height*.68)));expect(result[2]).toBe(width);
}
await f.locator("summary").tap();await f.locator("#compact").tap();
expect(await f.locator('#stage').evaluate(e=>e.clientHeight)).toBe(502);
await f.locator("summary").tap();await f.locator("#compact").tap();
expect(await f.locator('#stage').evaluate(e=>e.clientHeight)).toBe(612);
}finally{await browser.close()}
},18000)
