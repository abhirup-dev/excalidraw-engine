s=open('native.test.ts').read().split("await page.getByText('Open board')")[0]+"""
const t=performance.now();
await page.getByText('Open board').click();
await page.waitForFunction(()=>window.agentBoardSync?.status.phase==='synced' && window.reviewEditor?.getSceneElements().length>2000,null,{timeout:90000});
console.log('time to sync',Math.round(performance.now()-t));
await page.evaluate(async()=>{
 await Promise.all(Object.values(window.reviewEditor.getFiles()).map(async f=>{const im=new Image();im.src=f.dataURL;await im.decode()}));
 await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
});
console.log('two frames and decode',Math.round(performance.now()-t),await page.evaluate(()=>[window.agentBoardSync.status.rev,window.reviewEditor.getSceneElements().length,Object.keys(window.reviewEditor.getFiles()).length]));
await page.waitForTimeout(1500);
console.log('status',await page.evaluate(()=>window.agentBoardSync.status));
await page.screenshot({path:'phone-osi.png'});
const patch=performance.now();
const proc=Bun.spawn(['bash','push.sh','finish.json'],{stdout:'pipe'});
expect(await proc.exited).toBe(0);
console.log('ssh return',Math.round(performance.now()-patch));
await page.waitForFunction(()=>window.reviewEditor.getSceneElements().some(e=>e.id==='osi-finish'),null,{timeout:30000});
console.log('edit confirmed',Math.round(performance.now()-patch),await page.evaluate(()=>window.agentBoardSync.status));
}finally{await browser.close()}
},135000)
"""
open('perf.test.ts','w').write(s)
