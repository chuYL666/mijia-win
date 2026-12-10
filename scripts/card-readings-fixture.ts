// 卡片页补充读数预览：空调/风扇环境温湿度、净水器水温、体重秤最近体重。
import '../src/style.css';
import '../src/theme.css';
import '../src/ui/app-font.css';
import '../src/ui/home-card.css';
import {deviceArtwork} from '../src/ui/device-artwork';
import {deviceCardView} from '../src/ui/device-card-view';
import {sizeDeviceGrid} from '../src/ui/device-grid';
import {element} from '../src/ui/dom';
import type {Device} from '../src/types';

document.body.classList.add('monitor-mode');
const content=document.querySelector<HTMLElement>('.home-content')!;
const grid=element('div','device-grid');

// 按实现后的 caption 格式：房间 | 追加读数。
const cards:{device:Device;caption:string}[]=[
  {device:{did:'ac1',name:'空调 强劲风 超1.5匹 超一级能效',model:'xiaomi.airc.h64h00',specType:'urn:miot-spec-v2:device:air-conditioner:0000A004:xiaomi-h64h00:2',online:true,roomId:'r2',roomName:'二楼卧室'} as Device,caption:'二楼卧室 | 温度 25.5℃ 湿度 55%'},
  {device:{did:'fan1',name:'风扇',model:'dmaker.fan.p9',specType:'urn:miot-spec-v2:device:fan:0000A006:dmaker-p9:1',online:true,roomId:'r1',roomName:'一楼客厅'} as Device,caption:'一楼客厅 | 温度 26.0℃'},
  {device:{did:'pur1',name:'净水器',model:'xiaomi.waterpuri.lx20',specType:'urn:miot-spec-v2:device:water-purifier:0000A013:xiaomi-lx20:1',online:true,roomId:'r4',roomName:'一楼厨房'} as Device,caption:'一楼厨房 | 水温 23.5℃'},
  {device:{did:'scale1',name:'米家体脂秤 S400',model:'yunmai.scales.ms103',specType:'urn:miot-spec-v2:device:scale:0000A07D:yunmai-ms103:1',online:true,roomId:'r3',roomName:'出租屋卧室'} as Device,caption:'出租屋卧室 | 62.4kg'},
];
for(const {device,caption} of cards){
  grid.append(deviceCardView({device,shortcut:undefined,pending:false,artwork:deviceArtwork(device),caption,selected:false,open:()=>{},activate:()=>{}}));
}
content.append(grid);
sizeDeviceGrid(grid,cards.map(c=>c.device.did));
