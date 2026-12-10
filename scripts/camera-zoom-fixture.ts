// 摄像头滚轮缩放预览：用真实 attachCameraZoom + 带刻度的模拟监控画面演示。
import '../src/camera-player.css';
import {attachCameraZoom,zoomAtPoint,clampPan} from '../src/camera-zoom';

// 一张信息密集的“入户监控”画面：门牌、时间、刻度、车道线、小字，放大后能看出差别。
function scene(label:string,accent:string):string{
 return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
 <defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b2735"/><stop offset="1" stop-color="#3a4a5a"/></linearGradient>
 <pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M40 0H0V40" fill="none" stroke="#ffffff" stroke-opacity="0.07"/></pattern></defs>
 <rect width="1280" height="720" fill="url(#sky)"/><rect width="1280" height="720" fill="url(#grid)"/>
 <rect y="470" width="1280" height="250" fill="#20262c"/><path d="M0 470H1280" stroke="#596470" stroke-width="3"/>
 <path d="M120 720L520 470M1160 720L760 470" stroke="#d8c24a" stroke-width="4" stroke-dasharray="26 18"/>
 <rect x="430" y="150" width="420" height="320" fill="#2f3a46" stroke="#8a97a5" stroke-width="4"/>
 <rect x="470" y="196" width="340" height="230" fill="#151b22" stroke="#5c6b7a" stroke-width="3"/>
 <text x="640" y="330" fill="#e8edf2" font-family="monospace" font-size="58" text-anchor="middle">${label}</text>
 <text x="640" y="392" fill="${accent}" font-family="monospace" font-size="30" text-anchor="middle">ACCESS · CAM 01</text>
 <rect x="520" y="104" width="240" height="52" rx="8" fill="#0b1016" stroke="${accent}" stroke-width="3"/>
 <text x="640" y="140" fill="${accent}" font-family="monospace" font-size="28" text-anchor="middle">3 单元 1202</text>
 <g font-family="monospace" font-size="18" fill="#8fa0b0">
  <text x="24" y="40">REC ●</text><text x="1040" y="40">2026-12-10 11:23:47</text>
  <text x="24" y="700">CH01 · 2560×1440 · 25fps</text><text x="1000" y="700">LAT 31.23 / LON 121.47</text>
 </g>
 <g stroke="#7fe3d0" stroke-width="2" fill="none"><rect x="300" y="280" width="120" height="90"/><rect x="860" y="280" width="120" height="90"/></g>
 <text x="640" y="560" fill="#c7d0da" font-family="monospace" font-size="20" text-anchor="middle">请刷卡进入 · PLEASE SWIPE CARD</text>
 </svg>`;
}
const uri=(svg:string)=>`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

function makeVideo(host:HTMLElement,label:string,accent:string):HTMLVideoElement{
 const v=document.createElement('video');
 v.poster=uri(scene(label,accent));v.muted=true;v.playsInline=true;host.prepend(v);
 return v;
}
function badge(host:HTMLElement,id:string,text:string){
 const b=document.createElement('div');b.className='badge';b.id=id;b.textContent=text;host.prepend(b);return b;
}
function cursorAt(host:HTMLElement,x:number,y:number){
 const c=document.createElement('div');c.className='cursor';c.style.left=x+'px';c.style.top=y+'px';host.append(c);
}

// 用真实的缩放数学把画面设置到放大+平移状态（等价于在锚点滚轮后拖动）。
function zoomTo(zoom:ReturnType<typeof attachCameraZoom>,host:HTMLElement,anchorX:number,anchorY:number,scale:number,panX=0,panY=0){
 const rect=host.getBoundingClientRect();
 let t=zoomAtPoint({scale:1,x:0,y:0},anchorX,anchorY,scale);
 t=clampPan({scale:t.scale,x:t.x+panX,y:t.y+panY},rect.width,rect.height);
 // 直接写 transform，模拟滚轮+拖动后的最终状态
 const layer=host.querySelector<HTMLElement>('.camera-zoom-layer')!;
 layer.style.transform=`translate(${t.x}px,${t.y}px) scale(${t.scale})`;
 host.classList.add('camera-zoom-active');host.dataset.cameraZoom=String(t.scale);
 return t;
}

const detail=document.querySelector<HTMLElement>('#detail')!;
const detailVideo=makeVideo(detail,'入户','#ffcf5b');detail.querySelector('.badge')?.remove();
const detailBadge=badge(detail,'detail-badge','一楼入户 · 1.0×');
const zoom1=attachCameraZoom(detail,detailVideo);
// 先渲染一帧，再测量尺寸做缩放
requestAnimationFrame(()=>{
 const r=detail.getBoundingClientRect();
 const ax=r.width*0.5,ay=r.height*0.3;
 cursorAt(detail,ax-11,ay-11);
 const t=zoomTo(zoom1,detail,ax,ay,2.2,20,24);
 detailBadge.textContent=`一楼入户 · ${t.scale.toFixed(1)}× ｜ 已拖动`;
 document.querySelector('#detail-note')!.textContent=`在红圈位置滚轮放大到 ${t.scale.toFixed(1)}× 后向左下拖动：门牌号「3 单元 1202」保持清晰，锚点始终停在指针下；缩回 1× 自动归位。`;
});

const prepare=(id:string,label:string,accent:string,scale:number,panX:number,panY:number,anchor:number)=>{
 const host=document.querySelector<HTMLElement>(id)!;
 const v=makeVideo(host,label,accent);host.querySelector('.badge')?.remove();
 const b=badge(host,id+'-badge',`${label} · ${scale.toFixed(1)}×`);
 const z=attachCameraZoom(host,v);
 requestAnimationFrame(()=>{
  const r=host.getBoundingClientRect();const ax=r.width*anchor,ay=r.height*0.5;
  if(scale>1){cursorAt(host,ax-11,ay-11);const t=zoomTo(z,host,ax,ay,scale,panX,panY);b.textContent=`${label} · ${t.scale.toFixed(1)}×`;}
 });
};
prepare('#wall1','客厅','#7fe3d0',1,0,0,0.5);
prepare('#wall2','院子','#ff9f6e',2.8,40,-30,0.42);
