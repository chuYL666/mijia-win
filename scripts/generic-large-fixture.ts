// 通用大卡片适配预览（稳妥版）：控件严格按真实 spec 缓存编译结果复刻。
// 控件标签/类型/取值范围来自真实 spec 属性名；示例数值仅示意，运行时由云端 read_observed 实拉。
import '../src/style.css';
import '../src/theme.css';
import '../src/ui/app-font.css';
import '../src/ui/home-card.css';
import {deviceArtwork} from '../src/ui/device-artwork';
import {deviceCardView} from '../src/ui/device-card-view';
import {sizeDeviceGrid} from '../src/ui/device-grid';
import {element} from '../src/ui/dom';
import type {Device, HomeCardPresentation, Json} from '../src/types';

document.body.classList.add('monitor-mode');
const content=document.querySelector<HTMLElement>('.home-content')!;

type SliderRange={min:number;max:number;step:number};
type Item={device:Device;caption:string;caption2:string;controls:{id:string;kind:'toggle'|'choices'|'stepper'|'slider'|'reading';label:string;value:Json|null;state?:string;unit?:string;range?:SliderRange;options?:{label:string;value:Json}[];enabled?:boolean}[];rows:string[][]};

const toggle=(id:string,label:string,value:boolean)=>({id,kind:'toggle' as const,label,value});
const slider=(id:string,label:string,value:number,unit:string,range:SliderRange)=>({id,kind:'slider' as const,label,value,unit,range});
const reading=(id:string,label:string,text:string)=>({id,kind:'reading' as const,label,value:null,state:text});

// 与 compile_generic + 真实 spec 缓存一致：放行 7 类，剔除 camera/scale。
// 新增 router（纯读数：联网设备/上下行速度，屏蔽指示灯电源/亮度）与
// story-machine（音量调节 + 播放状态读数，灯光开关因意义低已省略）。
// 每个控件标注的 siid:piid 为真实绑定属性；数值为示例（云端实拉后替换）。
const items:Item[]=[
  {
    device:{did:'out1',name:'客厅插座',model:'chuangmi.plug.v3',specType:'urn:miot-spec-v2:device:outlet:0000A002:xiaomi:v3:1',online:true,roomId:'r1',roomName:'一楼客厅'} as Device,
    caption:'一楼客厅 | 功率 86.5W 温度 31℃',
    caption2:'电源 13:1 · 温度 12:2 · 功率 11:2 · 用电量 11:1',
    controls:[toggle('p','电源',true),reading('w','功率','86.5 W'),reading('t','温度','31 ℃'),reading('c','用电量','2.4 kWh')],
    rows:[['p'],['w','t','c']],
  },
  {
    device:{did:'heater1',name:'取暖器',model:'zhimi.heater.ma1',specType:'urn:miot-spec-v2:device:heater:0000A01A:zhimi:ma1:1',online:true,roomId:'r2',roomName:'二楼卧室'} as Device,
    caption:'二楼卧室 | 温度 22.4℃ 湿度 48%',
    caption2:'电源 2:1 · 目标温度 2:2[16–32] · 温度 3:1 · 湿度 3:2',
    controls:[toggle('p','电源',true),slider('t','目标温度',24,'℃',{min:16,max:32,step:1}),reading('et','温度','22.4 ℃'),reading('rh','湿度','48 %')],
    rows:[['p','t'],['et','rh']],
  },
  {
    device:{did:'mox1',name:'艾灸仪',model:'miai.moxibustion.v1',specType:'urn:miot-spec-v2:device:moxibustion:0000A08B:miai:v1:1',online:true,roomId:'r3',roomName:'出租屋卧室'} as Device,
    caption:'出租屋卧室 | 温度 42.0℃ · 剩余 30 分钟',
    caption2:'电源 3:1 · 目标温度 2:5[40–180] · 温度 2:6 · 剩余时间 2:4',
    controls:[toggle('p','电源',true),slider('tt','目标温度',60,'℃',{min:40,max:180,step:1}),reading('t','温度','42.0 ℃'),reading('l','剩余时间','30 分钟')],
    rows:[['p','tt'],['t','l']],
  },
  {
    device:{did:'cooker1',name:'电饭煲',model:'xiaomi.cooker.v1',specType:'urn:miot-spec-v2:device:cooker:0000A00B:xiaomi:v1:1',online:true,roomId:'r4',roomName:'一楼厨房'} as Device,
    caption:'一楼厨房 | 剩余 18 分钟（纯读数，无电源开关）',
    caption2:'剩余时间 3:3（spec 无可写电源/调节属性）',
    controls:[reading('l','剩余时间','18 分钟')],
    rows:[['l']],
  },
  {
    device:{did:'tb1',name:'电动牙刷',model:'oclean.toothbrush.v1',specType:'urn:miot-spec-v2:device:toothbrush:0000A07E:oclean:v1:1',online:true,roomId:'r3',roomName:'出租屋卧室'} as Device,
    caption:'出租屋卧室 | 电量 85%（纯读数）',
    caption2:'电量 2:1（spec 仅电量可读）',
    controls:[reading('b','电量','85 %')],
    rows:[['b']],
  },
  {
    device:{did:'rt1',name:'小米路由器',model:'xiaomi.router.ra50',specType:'urn:miot-spec-v2:device:router:0000A036:xiaomi:ra50:1',online:true,roomId:'r1',roomName:'一楼客厅'} as Device,
    caption:'一楼客厅 | 联网设备 12 台（纯读数，屏蔽指示灯电源/亮度）',
    caption2:'联网设备 2:3 · 下载速度 2:1 · 上传速度 2:2（指示灯开关/亮度不作为电源/调节）',
    controls:[reading('dev','联网设备','12 台'),reading('down','下载速度','8.4 MB/s'),reading('up','上传速度','1.2 MB/s')],
    rows:[['dev','down','up']],
  },
  {
    device:{did:'sm1',name:'故事机',model:'jiqid.story.v1',specType:'urn:miot-spec-v2:device:story-machine:0000A05B:jiqid:v1:1',online:true,roomId:'r3',roomName:'出租屋卧室'} as Device,
    caption:'出租屋卧室 | 播放中 · 音量 40%（灯光开关意义低，已省略）',
    caption2:'音量 2:1[0–100] · 播放状态 3:1',
    controls:[slider('v','音量',40,'%',{min:0,max:100,step:1}),reading('state','播放状态','播放中')],
    rows:[['v'],['state']],
  },
];

const grid=element('div','device-grid');
const legendLines:string[]=[];
for(const item of items){
  const controls=item.controls.map(c=>({
    ...c,
    id:c.id,
    fieldId:c.id,
    enabled:c.enabled??true,
    readBlocked:false,
    reason:null,
    options:c.options??[],
    range:c.kind==='slider'?{min:c.range?.min??0,max:c.range?.max??100,step:c.range?.step??1,unit:c.unit??''}:null,
    appearance:undefined,
  }));
  const presentation:HomeCardPresentation={
    did:item.device.did,templateId:'generic-large-v1',revision:1,
    headerControl:null,rows:item.rows,controls:controls as HomeCardPresentation['controls'],
  };
  const card=deviceCardView({
    size:'large',device:item.device,shortcut:undefined,pending:false,
    artwork:deviceArtwork(item.device),caption:item.caption,selected:false,
    open:()=>{},activate:()=>{},presentation,activateControl:()=>{},
  });
  grid.append(card);
  legendLines.push(`${item.device.name}：${item.caption2}`);
}
content.append(grid);
sizeDeviceGrid(grid,items.map(i=>i.device.did),false,undefined,2);

// 属性绑定说明放在网格下方，避免标注压住卡片读数（真机没有这层标注）。
const legend=element('div','bind-legend');
legend.append(element('b','','真实 spec 属性绑定（siid:piid）'));
for(const line of legendLines)legend.append(element('div','',line));
content.append(legend);
