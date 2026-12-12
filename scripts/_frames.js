const fs=require('fs');const path=require('path');const {Store}=require('../src/core/store');
const ff=require('../src/core/ffmpeg');const {buildRegistry}=require('../src/core/tools');
const T=process.env.TEMP+'\\ygcut-smoke';
(async()=>{
 const store=new Store();const reg=buildRegistry({store,ff,engine:{transports:()=>({})}});
 await reg.invoke('media.import',{files:[T+'\\v1.mp4',T+'\\a1.mp3',T+'\\img.png']});
 await reg.invoke('settings.set',{width:640,height:360});
 await reg.invoke('clip.add',{source:T+'\\v1.mp4',start:0});
 await reg.invoke('clip.add',{source:T+'\\img.png',kind:'image',start:3.2,duration:1.6});
 await reg.invoke('text.add',{content:'你好 YGCut',start:3.4,duration:2.6,fontSize:60,color:'#ffd166',stroke:{width:4,color:'#000000'}});
 for (const t of [1.0,2.1,4.2]){
   const r=await reg.invoke('export.frame',{t});
   const buf=Buffer.from(r.dataUrl.split(',')[1],'base64');
   fs.writeFileSync(path.join(T,`frame-${t}.png`),buf);
   console.log('t=',t,'mode',r.mode,'bytes',buf.length);
 }
})();
