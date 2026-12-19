import {createHash} from 'node:crypto'
const {Resvg}=require(process.env.HOME+'/Codes/Personal/excalidraw-engine/node_modules/@resvg/resvg-js');
const data=[];
const colors=['#6741d9','#9c36b5','#c2255c','#d9480f','#087f5b','#1864ab','#0b7285'];
const rep=(n,f)=>Array.from({length:n},(_,i)=>f(i)).join('');
const paths=[
'<rect x="18" y="28" width="164" height="144" rx="16"/><path d="M18 65H182M40 46h1m16 0h1m16 0h1M50 89h100M50 115h65M50 141h80"/>',
'<rect x="37" y="86" width="126" height="90" rx="18"/><path d="M63 86V61a37 37 0 0 1 74 0v25M100 126v20"/><circle cx="100" cy="121" r="7"/>',
'<path d="M20 39h109v64H79l-33 25v-25H20zM151 83h29v65h-24v24l-32-24H85v-22M45 69h56"/>',
rep(3,i=>'<rect x="24" y="'+(26+52*i)+'" width="68" height="34" rx="6"/><path d="M107 '+(43+52*i)+'h65m-15 -14 15 14-15 14"/>'),
'<path d="M100 37 36 155H164L100 37M100 37v74M36 155l64-44 64 44"/>'+[[100,37],[36,155],[164,155],[100,111]].map(([x,y])=>'<circle cx="'+x+'" cy="'+y+'" r="19"/>').join(''),
'<rect x="10" y="60" width="180" height="83" rx="10"/>'+rep(4,i=>'<rect x="'+(26+i*40)+'" y="87" width="26" height="29"/><path d="M'+(31+i*40)+' 130h15"/>'),
'<path d="M20 70Q100 -2 180 70M48 98Q100 48 152 98M76 124Q100 102 124 124"/><circle cx="100" cy="153" r="9"/>'
];
for(let j=0;j<7;j++){
const svg='<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640" viewBox="0 0 200 200"><rect width="200" height="200" fill="#f8f9ff" rx="40"/><g stroke="'+colors[j]+'" stroke-linejoin="round" stroke-linecap="round" stroke-width="8" fill="#f8f9ff">'+paths[j]+'</g></svg>'
const bytes=new Resvg(svg).render().asPng(),id=createHash('sha1').update(bytes).digest('hex');
data.push({id:'osi-png-'+j,type:'image',x:460+2680+18+(j%4)*313,y:1130+153+Math.floor(j/4)*320,width:178,height:178,fileId:id,status:'saved',scale:[1,1],crop:null,customData:{agentFile:{id,mimeType:'image/png',created:Date.now(),dataURL:'data:image/png;base64,'+bytes.toString('base64')}}});
}
await Bun.write('icons.json',JSON.stringify(data))
