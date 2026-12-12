const fs=require('fs');const path=require('path');const {spawnSync}=require('child_process');
const ff=require('../src/core/ffmpeg');const b=ff.locateBin();
const T=process.env.TEMP+'\\ygcut-smoke';const d=fs.mkdtempSync(path.join(T,'v-'));
for(const ss of ['1.0','2.1','3.6','4.2','5.5']){
  const o=path.join(d,'v'+ss+'.png');
  spawnSync(b.ffmpeg,['-hide_banner','-loglevel','error','-ss',ss,'-i',path.join(T,'deep.mp4'),'-frames:v','1','-update','1','-y',o],{encoding:'utf8'});
  console.log('t='+ss,'bytes',fs.existsSync(o)?fs.statSync(o).size:0);
}
console.log('D',d);
