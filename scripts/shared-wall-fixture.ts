// 共享摄像头进九宫格预览：验证「跟随单个家庭」模式下共享摄像头仍留在九宫格。
// 成员清单由真实的 scopeMonitorCatalog + selectedMonitorMembers 计算，和九宫格窗口一致。
import '../src/style.css';
import '../src/ui/app-font.css';
import {scopeMonitorCatalog,selectedMonitorMembers,type MonitorCatalog} from '../src/monitor-catalog';
import type {Device,Home} from '../src/types';

const dev=(did:string,name:string,room:string):Device=>({
  did,name,model:'chuangmi.camera.mock',online:true,roomId:room,roomName:room,sharedReadOnly:false,
});
const home=(id:string,name:string,shared=false):Home=>({id,name,ownerId:'me',rooms:[],shared});

const catalog:MonitorCatalog={
  scope:'me',generation:1,allHomes:false,incomplete:false,
  homes:[
    {home:home('mine','我的家'),devices:[
      dev('c1','客厅摄像头','客厅'),dev('c2','门口摄像头','玄关'),dev('c3','阳台摄像头','阳台'),
      dev('c4','书房摄像头','书房'),dev('c5','儿童房摄像头','儿童房'),dev('c6','车库摄像头','车库'),
    ],excludedDeviceIds:[]},
    // 别人共享过来的摄像头挂在虚拟家庭 shared:* 下。
    {home:home('shared:ali','阿莉（共享）',true),devices:[
      {...dev('c7','店铺摄像头','临街店铺'),sharedReadOnly:true},
      {...dev('c8','后厨摄像头','后厨'),sharedReadOnly:true},
    ],excludedDeviceIds:[]},
    {home:home('shared:parents','爸妈家（共享）',true),devices:[
      {...dev('c9','老家院子摄像头','院子'),sharedReadOnly:true},
    ],excludedDeviceIds:[]},
  ],
};

// 当前跟随的家庭：只选中「我的家」。修复前共享家庭被过滤掉，修复后保留。
const currentHomeId='mine';
const scoped=scopeMonitorCatalog(catalog,currentHomeId);
const members=selectedMonitorMembers(scoped);
const sharedCount=members.filter(({home:h})=>h.shared).length;

const app=document.querySelector<HTMLElement>('#fixture')!;
const bar=document.createElement('header');
bar.style.cssText='display:flex;align-items:center;gap:12px;height:44px;padding:0 16px;background:#171717;color:#fff;font:13px/1 sans-serif';
bar.innerHTML='<strong style="font-size:15px">米家监控</strong><span style="opacity:.6">·</span><span>家庭 · 我的家（跟随当前家庭）</span>';
const badge=document.createElement('span');
badge.textContent=`共 ${members.length} 路 · 其中 ${sharedCount} 路来自共享`;
badge.style.cssText='margin-left:auto;background:#2c4657;color:#a3c5d8;border:1px solid #3a6076;border-radius:999px;padding:5px 12px;font-size:12px';
bar.append(badge);
app.append(bar);

const note=document.createElement('p');
note.textContent='单家庭跟随模式下：自家摄像头 + 别人共享的摄像头一起进九宫格（共享的带「共享」标签）';
note.style.cssText='margin:0;padding:9px 16px;background:#0f1a22;color:#a3c5d8;font:12px/1.4 sans-serif';
app.append(note);

const grid=document.createElement('div');
grid.style.cssText='display:grid;grid-template-columns:repeat(3,1fr);gap:2px;padding:2px;background:#1b1b1b';
const pairs=['#7fd1c0/#3f7f9c','#8fb8e0/#3a5f8c','#c7d59a/#5c7a46','#e0b48f/#8c5f3a','#c3a0d8/#5f3a7a','#9ad0d8/#3a6a7a','#e0c48f/#8c6f3a','#a0d8b0/#3a7a52','#d89fa8/#7a3a48'];
members.forEach(({home:h,device:d},i)=>{
  const tile=document.createElement('div');
  tile.style.cssText='position:relative;aspect-ratio:16/9;overflow:hidden;background:#0d0f12';
  const [a,b]=pairs[i%pairs.length].split('/');
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="640" height="360" fill="url(#g)"/><rect x="3" y="3" width="634" height="354" fill="none" stroke="#ffffff33" stroke-width="3"/></svg>`;
  const img=document.createElement('img');
  img.src=`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  img.style.cssText='position:absolute;inset:0;width:100%;height:100%;object-fit:cover';
  img.alt='';
  tile.append(img);

  const top=document.createElement('div');
  top.style.cssText='position:absolute;left:8px;top:8px;right:8px;display:flex;align-items:center;gap:6px';
  const name=document.createElement('span');
  name.textContent=d.name;
  name.style.cssText='background:#000a;color:#fff;border-radius:4px;padding:3px 7px;font:12px/1.3 sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
  top.append(name);
  if(h.shared){
    const tag=document.createElement('span');
    tag.textContent='共享';
    tag.style.cssText='flex:none;background:#cfe4f0;color:#1c4a63;border:1px solid #8fb8cf;border-radius:999px;padding:2px 7px;font:600 11px/1 sans-serif';
    top.append(tag);
  }
  tile.append(top);

  const src=document.createElement('span');
  src.textContent=`${h.shared?h.name.replace('（共享）',''):h.name} · ${d.roomName}`;
  src.style.cssText='position:absolute;left:8px;bottom:8px;background:#0008;color:#e8eef2;border-radius:4px;padding:2px 7px;font:11px/1.3 sans-serif';
  tile.append(src);

  grid.append(tile);
});
app.append(grid);

(window as any).__sharedWall={members:members.map(({home:h,device:d})=>({name:d.name,home:h.name,shared:h.shared})),sharedCount};
