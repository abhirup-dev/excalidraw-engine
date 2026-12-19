import {test,expect} from 'bun:test';
import {chromium} from 'playwright';
test('live table of contents',async()=>{
 const b=await chromium.launch({executablePath:process.env.HOME+"/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell"});
 try {
 const page=await b.newPage({isMobile:true,hasTouch:true,viewport:{width:390,height:844},deviceScaleFactor:1,colorScheme:'dark'});
 await page.goto((await Bun.file('invite').text()).trim(),{timeout:30000});
 await page.waitForFunction(()=>document.querySelector('#status')?.textContent==='Live',null,{timeout:13000});
 const toc=page.getByLabel("Table of contents");
 await toc.waitFor({timeout:4000});const count=await toc.locator("option").count()-1;
 console.log('sections',count);
 const elements=await page.evaluate(()=>window.reviewEditor.getSceneElements());
 await Bun.write('browser.json',JSON.stringify({elements}));
 for(let i=1;i<=count;i++){
  await toc.selectOption({index:i});await page.waitForTimeout(425);
  await page.screenshot({path:'view'+i+'.png'});
  const result=await page.evaluate(()=>{const a=window.reviewEditor.getAppState();return [a.width/2/a.zoom.value-a.scrollX,a.height/2/a.zoom.value-a.scrollY,a.zoom.value,window.agentBoardSync.status.sentOps]});
  console.log(i,result.map(Math.round));expect(result[3]).toBe(0);
 }
 }finally{await b.close()}
},55000)
