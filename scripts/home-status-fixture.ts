// 首页设备图标卡片的在线/离线筛选预览：模拟「在线设备」清单里的勾选效果。
import '../src/style.css';
import '../src/theme.css';
import '../src/ui/app-font.css';
import '../src/ui/home-card.css';
import '../src/ui/dashboard.css';
import {dashboardSection,type DashboardStatusFilter} from '../src/dashboard';
import {deviceArtwork} from '../src/ui/device-artwork';
import {deviceCardView} from '../src/ui/device-card-view';
import {sizeDeviceGrid} from '../src/ui/device-grid';
import {element} from '../src/ui/dom';
import type {Device} from '../src/types';

const rooms=['一楼客厅','二楼卧室','出租屋卧室','一楼厨房','二楼客厅'];
const models=['yeelink.light.bulb1','cuco.plug.v3','lumi.acpartner.mcn02','xiaomi.waterpuri.lx20','dmaker.fan.p9','xiaomi.aircondition.mt5'];
const devices:Device[]=Array.from({length:31},(_,index)=>({
  did:`d${index+1}`,
  name:`设备 ${index+1}`,
  model:models[index%models.length],
  specType:`urn:miot-spec-v2:device:generic:0000A001:x:1`,
  online:index<21,
  roomId:rooms[index%rooms.length],
  roomName:rooms[index%rooms.length],
})) as Device[];

const content=document.querySelector<HTMLElement>('.home-content')!;
const grid=element('div','device-grid');
let show:DashboardStatusFilter={online:true,offline:true};

const drawGrid=()=>{
  grid.replaceChildren();
  const visible=devices.filter(device=>show[device.online?'online':'offline']);
  for(const device of visible){
    grid.append(deviceCardView({
      device,
      shortcut:undefined,
      pending:false,
      artwork:deviceArtwork(device),
      caption:`${device.roomName} | ${device.online?'在线':'离线'}`,
      selected:false,
      open:()=>{},
      activate:()=>{},
    }));
  }
  sizeDeviceGrid(grid,visible.map(device=>device.did));
};
content.append(dashboardSection({points:[],devices,monitors:[],},{account:'fixture',homeId:'home',statusFilter:show,onDeviceStatusFilter:next=>{show={...next};drawGrid();}}),grid);
drawGrid();

const query=new URLSearchParams(location.search);
setTimeout(()=>{
  (document.querySelector('.dashboard-chip') as HTMLButtonElement)?.click();
  if(query.get('status')==='online'||query.get('status')==='offline'){
    const key=query.get('status')==='online'?'dashboard-status-offline':'dashboard-status-online';
    // 清单里的 data-focus-key 用状态名标注，直接取消另一类勾选。
    const item=[...document.querySelectorAll<HTMLButtonElement>('.dashboard-sheet-filter-item')]
      .find(button=>button.textContent?.includes(query.get('status')==='online'?'离线':'在线'));
    item?.click();
    void key;
  }
},300);
