// 共享设备卡片修复预览：摄像头不显示开关，所有共享设备使用云端产品图。
// 只用于截图确认样式，不连云端、不写设备。
import '../src/style.css';
import '../src/theme.css';
import '../src/ui/app-font.css';
import '../src/ui/home-card.css';
import {deviceCardView} from '../src/ui/device-card-view';
import {sizeDeviceGrid} from '../src/ui/device-grid';
import {deviceArtwork} from '../src/ui/device-artwork';
import type {CardSize} from '../src/card-size';
import type {Device,HomeCardEntry} from '../src/types';

document.documentElement.dataset.theme = 'dark';
const style = document.createElement('style');
style.textContent = `body{margin:0;background:var(--home-background,#142d40);font-family:var(--app-font)}
#fixture{padding:22px 24px;min-width:900px}
.fixture-title{font-size:20px;font-weight:600;color:#eaf4ff;margin:0 0 14px}
.fixture-note{font-size:12px;color:#8fb4cf;margin:-8px 0 18px}
.room-tabs{display:flex;gap:18px;border-bottom:1px solid rgba(255,255,255,.08);margin:0 0 18px;padding:0 2px 10px}
.room-tab{border:0;background:transparent;color:#8fb4cf;font-size:14px;padding:5px 0;cursor:default}
.room-tab.active{color:#fff;border-bottom:2px solid #45b6f5}
.device-grid{display:grid;grid-template-columns:repeat(var(--grid-columns,4),minmax(0,1fr));gap:12px;align-content:start}
.device-card h3,.device-room{margin:0}`;
document.head.append(style);

const fixture = document.getElementById('app')!;
fixture.id = 'fixture';
fixture.innerHTML = `<h1 class="fixture-title">共享设备</h1>
<p class="fixture-note">摄像头只保留打开入口，不再显示电源开关；共享设备图标沿用云端产品图。</p>
<nav class="room-tabs"><span class="room-tab">全屋</span><span class="room-tab active">共享设备 2</span></nav>`;
const grid = document.createElement('div');
grid.className = 'device-grid';
fixture.append(grid);

const dataUrl = async (path:string):Promise<string>=>{
 const response=await fetch(path);
 const blob=await response.blob();
 return new Promise((resolve,reject)=>{
  const reader=new FileReader();
  reader.onload=()=>resolve(String(reader.result));
  reader.onerror=()=>reject(reader.error);
  reader.readAsDataURL(blob);
 });
};

const cameraArt=await dataUrl('/scripts/camera-fixture.png');
const fanArt=await dataUrl('/website/public/devices/fan.png');

const camera:Device={did:'shared-camera',name:'楼梯外',model:'chuangmi.camera.049a01',online:true,
 roomId:'',roomName:'阿莉 · 共享设备',icon:cameraArt,customIcon:cameraArt,productIcon:cameraArt} as Device;
const fan:Device={did:'shared-fan',name:'散热风扇',model:'cuco.plug.cp1',online:true,
 roomId:'',roomName:'阿莉 · 共享设备',icon:fanArt,customIcon:fanArt,productIcon:fanArt} as Device;

const cameraCard=deviceCardView({size:'medium' as CardSize,device:camera,shortcut:undefined,pending:false,
 artwork:deviceArtwork(camera),caption:'阿莉 · 共享设备',badge:'共享',selected:false,open:()=>{},activate:()=>{}});
cameraCard.dataset.shared='true';
cameraCard.dataset.fixtureCamera='true';

const fanShortcut={did:fan.did,kind:'power',selected:true,enabled:true,visible:true,highlight:false,
 reason:null,binding:{siid:2,piid:1},action:'off',cardType:0} as HomeCardEntry;
const fanCard=deviceCardView({size:'medium' as CardSize,device:fan,shortcut:fanShortcut,pending:false,
 artwork:deviceArtwork(fan),caption:'阿莉 · 共享设备',badge:'共享',selected:false,open:()=>{},activate:()=>{}});
fanCard.dataset.shared='true';

grid.append(cameraCard,fanCard);
sizeDeviceGrid(grid,[camera.did,fan.did]);
