import {test,expect} from "bun:test";
import {chromium} from "playwright";
test('private VPS editor',async()=>{
const browser=await chromium.launch({executablePath:process.env.HOME+"/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell"});
try{
const page=await browser.newPage();
page.on("pageerror",e=>console.log(e.message.slice(0,120)));
await page.setContent('<iframe sandbox="allow-scripts allow-forms allow-popups allow-downloads" width="728" height="570"></iframe>');
const load=async()=>{
await page.evaluate(html=>document.querySelector("iframe").srcdoc=html,await Bun.file("atlas.html").text());
const f=page.frames()[1];
await f.waitForFunction(()=>window.lastStatus?.phase==='synced',null,{timeout:90000}).catch(async e=>{console.log(await f.evaluate(()=>window.lastStatus));throw e});
expect(await f.evaluate(()=>window.origin)).toBe('null');
return f;
};
let f=await load();
console.log(await f.evaluate(()=>[window.lastStatus.rev,window.reviewEditor.getSceneElements().length,!!document.querySelector('#wait')]));
expect(await f.evaluate(()=>window.reviewEditor.getSceneElements().length)).toBeGreaterThan(0);
expect(await f.evaluate(()=>!!document.querySelector('#wait'))).toBe(false);
}finally{await browser.close()}
},110000)
