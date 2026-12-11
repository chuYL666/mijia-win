// 九宫格独立窗口的在线/离线筛选预览：标题栏「筛选」按钮 + 摄像头网格按状态过滤。
import '../src/ui/monitor-wall.css';
import '../src/ui/dropdown.css';
import '../src/ui/app-font.css';
import {element} from '../src/ui/dom';
import {dropdownMenu} from '../src/ui/dropdown';
import {deviceStatusFilter,deviceStatusMode,deviceVisible,type DeviceStatusFilter,type DeviceStatusMode} from '../src/device-status-filter';

interface Fake{online:boolean;name:string;room:string}

const cameras:Fake[]=[
 {online:true,name:'客厅摄像头',room:'一楼客厅'},
 {online:true,name:'门口摄像头',room:'一楼玄关'},
 {online:false,name:'车库摄像头',room:'负一楼车库'},
 {online:true,name:'阳台摄像头',room:'二楼阳台'},
 {online:false,name:'后院摄像头',room:'后院'},
 {online:true,name:'书房摄像头',room:'二楼书房'},
 {online:false,name:'储藏间摄像头',room:'储藏间'},
 {online:true,name:'儿童房摄像头',room:'二楼儿童房'},
 {online:true,name:'老人房摄像头',room:'二楼老人房'},
 {online:false,name:'地下室摄像头',room:'负一楼'},
];

const STATUS_LABEL:Record<DeviceStatusMode,string>={all:'全部摄像头',online:'只看在线',offline:'只看离线'};

document.body.classList.add('monitor-mode','desktop-framed','monitor-controls-visible');
const app=document.getElementById('app')!;

// 标题栏：模拟桌面框架的监控动作区。
const bar=element('header','desktop-titlebar');
bar.style.cssText='position:absolute;inset:0 0 auto 0;display:flex;align-items:center;gap:8px;padding:6px 12px;background:#171717e8;color:#fff;z-index:30';
const drag=element('div','desktop-title-drag');
drag.style.cssText='flex:1';
const actions=element('div','desktop-monitor-actions');
actions.style.cssText='display:flex;align-items:center;gap:8px';

const statusButton=element('button','desktop-monitor-action monitor-status-button','筛选');
statusButton.type='button';
statusButton.setAttribute('aria-haspopup','menu');
statusButton.setAttribute('aria-expanded','false');
statusButton.style.cssText='border:0;background:#ffffff15;color:#fff;border-radius:5px;padding:5px 12px;font-size:12px';
const homeButton=element('button','desktop-monitor-action monitor-home-button','切换家庭');
homeButton.type='button';
homeButton.style.cssText='border:0;background:#ffffff15;color:#fff;border-radius:5px;padding:5px 12px;font-size:12px';
actions.append(statusButton,homeButton);
bar.append(drag,actions);
app.append(bar);

const grid=element('div','monitor-grid');
grid.style.cssText='position:absolute;inset:0;display:grid;gap:1px;background:#292929;grid-template-columns:repeat(3,1fr);grid-auto-rows:1fr';
app.append(grid);

let filter:DeviceStatusFilter=deviceStatusFilter('all');
let openMenu=false;

const draw=()=>{
 grid.replaceChildren();
 const visible=cameras.filter(camera=>deviceVisible(camera,filter));
 for(const camera of visible){
  const tile=element('div','monitor-tile');
  tile.style.cssText='position:relative;background:#0d0f12;overflow:hidden;display:grid;place-items:center';
  const state=element('div','monitor-state');
  state.style.cssText='inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:8px;color:#9aa0a8;font-size:13px';
  state.append(element('span','',camera.online?'● 在线':'○ 离线'));
  const name=element('span','monitor-name',camera.name);
  name.style.cssText='position:absolute;left:8px;top:8px;opacity:1;background:#0008;padding:3px 7px;border-radius:4px;font-size:12px;color:#fff';
  tile.append(state,name);
  grid.append(tile);
 }
 const offline=cameras.filter(camera=>!camera.online).length;
 statusButton.textContent=`筛选 · ${STATUS_LABEL[deviceStatusMode(filter)]}`;
 grid.dataset.summary=`显示 ${visible.length} / ${cameras.length} 台（离线 ${offline} 台）`;
};

statusButton.addEventListener('click',()=>{
 if(openMenu){openMenu=false;return;}
 openMenu=true;
 const modes:DeviceStatusMode[]=['all','online','offline'];
 const current=deviceStatusMode(filter);
 const menu=dropdownMenu({label:'筛选摄像头',id:'monitor-status-menu',className:'monitor-status-menu',selection:true,
  items:modes.map(mode=>({value:mode,label:STATUS_LABEL[mode],selected:mode===current})),
  choose:value=>{
   openMenu=false;
   const mode=modes.find(item=>item===value);if(!mode)return;
   filter=deviceStatusFilter(mode);
   draw();
  }});
 menu.style.cssText='position:fixed;z-index:120;right:96px;top:40px;min-width:150px;background:#1b1b1bf2;color:#fff;border:1px solid #535353;border-radius:8px;padding:5px';
 document.body.append(menu);
});
document.addEventListener('click',event=>{
 if(!openMenu)return;
 if(event.target instanceof Node&&event.target.closest('.monitor-status-menu'))return;
 if(event.target instanceof Node&&event.target.closest('.monitor-status-button'))return;
 openMenu=false;
 document.querySelectorAll('.monitor-status-menu').forEach(node=>node.remove());
});

draw();

// 截图参数：?status=online / offline / all 控制初始筛选，menu=1 展开菜单。
const query=new URLSearchParams(location.search);
const mode=query.get('status');
if(mode==='online'||mode==='offline'){filter=deviceStatusFilter(mode);draw();}
if(query.get('menu')==='1'){statusButton.click();}
