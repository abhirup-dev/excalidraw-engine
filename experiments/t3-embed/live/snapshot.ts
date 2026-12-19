const link=new URL((await Bun.file("invite").text()).trim());
const ws=new WebSocket("wss://"+link.host+"/socket/"+link.pathname.split('/').pop(),{headers:{Origin:"https://localhost"}});
ws.onopen=()=>ws.send(JSON.stringify({token:link.hash.slice(1)}));
ws.onmessage=async e=>{const m=JSON.parse(e.data).msg;if(!m)return;console.log(Object.keys(m),m.elements?.length);if(m.type==='scene'){await Bun.write("snapshot.json",JSON.stringify(m.elements));ws.close();process.exit(0)}};
setTimeout(()=>process.exit(1),90000)
