import './ui/dashboard.css';
import {element} from './ui/dom';
import {dismissOutsideMenu} from './ui/dialog-dismiss';
import type {Device,HomeCardStatus} from './types';
import type {DeviceStatusFilter} from './device-status-filter';

/** 一条采样点只包含当场读到的字段，缺项留空，不做插值。 */
export interface DashboardPoint{at:number;temperature?:number;humidity?:number;power?:number;tds?:number;weight?:number;water?:number}
export type DashboardMetric='temperature'|'humidity'|'power'|'tds'|'weight'|'water';
/** 云端历史里存在的指标；功率卡已换成用电统计，体重与水质卡已移除，都不再单独取数。 */
/** 云端历史里存在的指标；用水量单独成卡（日用量），不再并进 2 分钟桶。 */
type HistoryMetric='temperature'|'humidity';
const METRICS:readonly HistoryMetric[]=['temperature','humidity'];
const FIELD_LABEL:Record<DashboardMetric,string>={temperature:'温度',humidity:'湿度',power:'功率',tds:'水质',weight:'体重',water:'用水量'};
const FIELD_UNIT:Record<DashboardMetric,string>={temperature:'°C',humidity:'%',power:'W',tds:'ppm',weight:'kg',water:'L'};
const STORAGE_KEY='mijia.desktop.dashboard.v1';
/** 2 分钟一个采样点：切回首页立刻能看到当前值，趋势也不用等太久。 */
const BUCKET=2*60*1000;
const RETENTION=7*24*60*60*1000;
const MAX_POINTS=5000;

type Stored={[homeId:string]:DashboardPoint[]};

function readStore():Stored{
 try{const raw=localStorage.getItem(STORAGE_KEY);if(!raw)return {};const parsed=JSON.parse(raw);return parsed&&typeof parsed==='object'?parsed as Stored:{};}catch{return {};}
}
function writeStore(store:Stored):void{
 try{localStorage.setItem(STORAGE_KEY,JSON.stringify(store));}catch{/* 配额满时保留旧数据，不影响界面 */}
}
function valid(value:unknown):value is number{return typeof value==='number'&&Number.isFinite(value);}

/** 同一 2 分钟窗口只保留一次采样，刷新页面不会堆出重复点。 */
export function appendPoint(homeId:string,point:DashboardPoint,now=Date.now()):DashboardPoint[]{
 if(!homeId)return [];
 const bucket=Math.floor(now/BUCKET)*BUCKET;
 const store=readStore();
 const points=(store[homeId]??[]).filter(entry=>valid(entry.at)&&now-entry.at<=RETENTION);
 const index=points.findIndex(entry=>entry.at===bucket);
 if(index>=0){
  const previous=points[index];
  // 同一桶里只覆盖这次真读到的指标：某一路瞬时读失败不该把刚才的值抹掉。
  const merged={...previous,at:bucket};
  let changed=false;
  for(const metric of METRICS){
   const value=point[metric];
   if(value===undefined||previous[metric]===value)continue;
   merged[metric]=value;changed=true;
  }
  // 读数没变就别重写 localStorage（每 30 秒采样一次，写一次要序列化整段历史）。
  if(!changed)return points;
  points[index]=merged;
 }else points.push({...point,at:bucket});
 points.sort((a,b)=>a.at-b.at);
 store[homeId]=points.slice(-MAX_POINTS);
 writeStore(store);
 return store[homeId];
}
export function loadPoints(homeId:string):DashboardPoint[]{
 if(!homeId)return [];
 const points=(readStore()[homeId]??[]).filter(entry=>valid(entry.at)&&Date.now()-entry.at<=RETENTION);
 return points.sort((a,b)=>a.at-b.at);
}
export function clearPoints(homeId:string):void{
 const store=readStore();delete store[homeId];writeStore(store);
}

/** 后端按指标各返回一条云端时序（时间戳是秒）。 */
export interface DashboardSample{at:number;value:number}
export interface DashboardEnergyUsage{did:string;name:string;model:string;today?:number|null;yesterday?:number|null;month?:number|null}
/** 单台用水设备的今日/当月用量（升）。 */
export interface DashboardWaterDevice{did:string;name:string;model:string;today?:number|null;month?:number|null}
export interface DashboardHistory{
 fetchedAt:number;
 temperature:DashboardSample[];
 humidity:DashboardSample[];
 /** 温度/湿度实际取自哪台设备，用来在卡片上标注来源。 */
 climateDevice?:string;
 /** 这份冷热数据是手动指定来源还是自动接入温湿度计。 */
 climateManual?:boolean;
 /** 近 14 天全屋每日用水量（升），直接画柱状图。 */
 water:DashboardSample[];
 /** 用水量：当日 / 当月累计（升），多台设备求和。 */
 waterToday?:number|null;
 waterMonth?:number|null;
 /** 每台用水设备的分项。 */
 waterDevices:DashboardWaterDevice[];
 /** 全屋用电：今日 / 近 30 天合计（kWh）与每台设备分项。 */
 energyToday?:number|null;
 energyMonth?:number|null;
 energyDays:DashboardSample[];
 energy:DashboardEnergyUsage[];
 warnings:string[];
}

/** 把云端历史并进本地采样：按 2 分钟桶对齐，同一桶取平均（功率求和、体重取最大）。 */
export function mergeHistory(homeId:string,history:DashboardHistory,now=Date.now()):DashboardPoint[]{
 if(!homeId)return [];
 const store=readStore();
 const byBucket=new Map<number,DashboardPoint>();
 for(const point of store[homeId]??[]){
  if(valid(point.at)&&now-point.at<=RETENTION)byBucket.set(point.at,point);
 }
 for(const metric of METRICS){
  const buckets=new Map<number,number[]>();
  for(const sample of history[metric]??[]){
   if(!valid(sample.value)||!valid(sample.at))continue;
   const at=Math.floor((sample.at*1000)/BUCKET)*BUCKET;
   if(now-at>RETENTION)continue;
   const values=buckets.get(at);
   if(values)values.push(sample.value);else buckets.set(at,[sample.value]);
  }
  for(const [at,values] of buckets){
   const total=values.reduce((sum,value)=>sum+value,0);
   byBucket.set(at,{...(byBucket.get(at)??{at}),[metric]:Math.round(total/values.length*10)/10});
  }
 }
 const merged=[...byBucket.values()].sort((a,b)=>a.at-b.at).slice(-MAX_POINTS);
 store[homeId]=merged;writeStore(store);
 return merged;
}

/** 温度、湿度、功率、用水量只认带单位的读数，聚合时取平均/求和。
 *  指定了温湿度来源设备时只认那一台；否则排除水温、目标温度这类非室温读数，
 *  免得把热水、烹饪温度混进「室内温度」。
 *  实时观测读失败时后端会退回云端缓存，这类字段 `live` 为 false 但值仍然真实，
 *  所以这里不再要求 live，否则整块看板会一直显示「--」。 */
export function collectMetrics(statuses:HomeCardStatus[]|undefined, climateDeviceId?:string):Omit<DashboardPoint,'at'>{
 const temperatures:number[]=[],humidities:number[]=[],powers:number[]=[],waters:number[]=[];
 for(const status of statuses??[]){
  if(climateDeviceId&&status.did!==climateDeviceId)continue;
  for(const field of status.fields??[]){
   if(!valid(field.value))continue;
   const unit=(field.format?.unit??'').toLowerCase();
   const label=field.format?.label??'';
   const roomTemperature=!/水温|目标|设定|设置|出水|烹饪|冷藏|冷冻|变温|机身|电池|回水/.test(label);
   if(unit==='celsius'||unit==='°c'||unit==='℃'){if(roomTemperature)temperatures.push(field.value);}
   else if(field.format?.percentage||unit==='%'||unit==='percentage'){if(/湿/.test(label))humidities.push(field.value);}
   else if(unit==='watt'||unit==='w')powers.push(field.value);
   else if(unit==='liter'||unit==='litre'||unit==='l')waters.push(field.value);
  }
 }
 const average=(values:number[])=>values.length?Math.round(values.reduce((sum,value)=>sum+value,0)/values.length*10)/10:undefined;
 return {
  temperature:average(temperatures),
  humidity:average(humidities),
  power:powers.length?Math.round(powers.reduce((sum,value)=>sum+value,0)*10)/10:undefined,
  water:waters.length?Math.round(Math.max(...waters)*10)/10:undefined,
 };
}
export function metricSeries(points:DashboardPoint[],metric:DashboardMetric,limit=24):number[]{
 const values=points.map(point=>point[metric]).filter(valid);
 return values.slice(-limit);
}
/** 和 `metricSeries` 一样，但带上每个点的时间，给悬浮提示用。 */
export function metricSamples(points:DashboardPoint[],metric:DashboardMetric,limit=24):{value:number;at:number}[]{
 const samples: {value:number;at:number}[]=[];
 for(const point of points){
  const value=point[metric];
  if(valid(value))samples.push({value,at:point.at});
 }
 return samples.slice(-limit);
}
export function latestValue(points:DashboardPoint[],metric:DashboardMetric):number|undefined{
 return latestSample(points,metric)?.value;
}
/** 同时给出这个读数的时间，用来区分「刚读到」和「几小时前的云端历史」。 */
export function latestSample(points:DashboardPoint[],metric:DashboardMetric):{value:number;at:number}|undefined{
 for(let index=points.length-1;index>=0;index-=1){
  const value=points[index][metric];
  if(valid(value))return {value,at:points[index].at};
 }
}
/** 设备分类只按型号/类型匹配，不做推测。 */
function isLight(device:Device):boolean{return /\.light\.|\.light$|:light:/.test(`${device.model}:${device.specType??''}`);}
function isAir(device:Device):boolean{return /air-conditioner|airconditioner|\.acpartner\./.test(`${device.specType??''}:${device.model}`);}
function isPlug(device:Device):boolean{return /plug|outlet|socket/.test(`${device.model}:${device.specType??''}`);}
/** 概览只统计账号里真实存在的设备，不做推测。 */
export function overviewCounts(devices:Device[],monitorCount:number){
 const online=devices.filter(device=>device.online).length;
 return {
  online,
  total:devices.length,
  lights:devices.filter(isLight).length,
  airs:devices.filter(isAir).length,
  plugs:devices.filter(isPlug).length,
  monitors:monitorCount,
 };
}

/** 趋势柱：每根柱子带自己的数值和时间，鼠标停上去就显示。
 *  `daily` 用于按天统计的序列，横轴提示改成「月/日」而不是「时:分」。 */
function sparkline(samples:{value:number;at:number}[],unit='',daily=false,hint?:string):HTMLElement{
 const chart=element('div','dashboard-spark');
 if(samples.length<2){
  chart.dataset.empty='true';
  // 一个点就已经存下了，差的只是「再来一个点」——按实际间隔提示，别吓人。
  chart.append(element('span','dashboard-spark-hint',hint??(samples.length?`再等 ${BUCKET/60000} 分钟出趋势`:'正在读取当前读数')));
  return chart;
 }
 const values=samples.map(sample=>sample.value);
 const max=Math.max(...values),min=Math.min(...values),span=Math.max(max-min,0.0001);
 const tip=element('span','dashboard-spark-tip');
 tip.hidden=true;
 for(const sample of samples){
  const bar=element('i','dashboard-spark-bar');
  bar.style.height=`${Math.max(6,Math.round((sample.value-min)/span*100))}%`;
  const text=`${sample.value}${unit} · ${daily?day(sample.at):clock(sample.at)}`;
  bar.dataset.tip=text;
  bar.title=text;
  bar.addEventListener('mouseenter',()=>{
   tip.textContent=text;
   tip.hidden=false;
  });
  bar.addEventListener('mouseleave',()=>{
   tip.hidden=true;
  });
  chart.append(bar);
 }
 chart.append(tip);
 return chart;
}

/** 用水统计：今日 / 当月 + 近 14 天日用量，逐台明细折叠在右上角。 */
export interface DashboardWater{
 today?:number|null;
 month?:number|null;
 devices:DashboardWaterDevice[];
 days:{at:number;value:number}[];
}

/** 净水器页面查到的用水统计（升）。 */
export interface DashboardWaterUsage{
 today?:number|null;
 month?:number|null;
 days:{at:number;value:number}[];
}

function liter(value:number|undefined|null):string{
 if(typeof value!=='number'||!Number.isFinite(value))return '--';
 // 一律保留一位小数：129.5 显示成 130 会让人以为少算了半升。
 return value.toFixed(1);
}

/** 云端原始样本可能是 23.57201245917，卡片上只保留一位小数。 */
function reading(value:number):string{
 if(!Number.isFinite(value))return '--';
 const rounded=Math.round(value*10)/10;
 return Number.isInteger(rounded)?String(rounded):rounded.toFixed(1);
}

/** 用水统计卡：今日为读数，本月在下方，柱状图是每天的用量。 */
function waterCard(water:DashboardWater|undefined,onOpen?:((did:string)=>void)):HTMLElement{
 const card=element('article','dashboard-card');
 card.dataset.metric='water';
 const devices=water?.devices??[];
 const head=element('header','dashboard-card-head',element('span','dashboard-card-label','用水统计'));
 const list=devices.length?element('div','dashboard-energy-list'):undefined;
 if(list){
  const toggle=element('button','dashboard-energy-toggle',`${devices.length} 台设备`);
  toggle.type='button';
  toggle.dataset.focusKey='dashboard-water-toggle';
  toggle.setAttribute('aria-expanded','false');
  toggle.title='展开每台设备的用水量';
  list.hidden=true;
  toggle.addEventListener('click',()=>{
   const open=toggle.getAttribute('aria-expanded')==='true';
   toggle.setAttribute('aria-expanded',open?'false':'true');
   toggle.title=open?'展开每台设备的用水量':'收起每台设备的用水量';
   list.hidden=open;
  });
  head.append(toggle);
 }else head.append(element('span','dashboard-card-when',water?'暂无用水设备':'读取中'));
 card.append(head);
 const today=typeof water?.today==='number'?water.today:undefined;
 card.append(element('p','dashboard-card-value',
  element('strong','',today===undefined?'--':liter(today)),
  element('span','dashboard-card-unit',today===undefined?'':'L 今日')));
 const month=typeof water?.month==='number'?water.month:undefined;
 card.append(element('p','dashboard-energy-sub',`本月 ${liter(month)} L`));
 if(list){
  for(const device of devices){
   const row=element(onOpen?'button':'div',`dashboard-energy-row${onOpen?' dashboard-energy-row-link':''}`);
   if(onOpen)(row as HTMLButtonElement).type='button';
   row.append(element('span','dashboard-energy-name',device.name||device.model),
    element('span','dashboard-energy-value',`今日 ${liter(device.today)} L`));
   if(onOpen)row.addEventListener('click',()=>onOpen(device.did));
   list.append(row);
  }
  card.append(list);
 }
 card.append(sparkline(water?.days??[],' L',true,'云端暂无每日用水记录'));
 return card;
}

function metricCard(metric:DashboardMetric,points:DashboardPoint[],climate?:{device?:string;manual?:boolean}):HTMLElement{
 const latest=latestSample(points,metric);
 const value=latest?.value;
 const series=metricSamples(points,metric);
 const card=element('article','dashboard-card');
 card.dataset.metric=metric;
 const head=element('header','dashboard-card-head',element('span','dashboard-card-label',FIELD_LABEL[metric]));
 // 标出读数来自哪台设备，避免「看板温度跟我桌上的温湿度计对不上」时无从判断。
 if(climate?.device&&(metric==='temperature'||metric==='humidity')){
  const source=element('span','dashboard-card-source',climate.device);
  source.title=climate.manual?`读数来源：${climate.device}（设置中手动指定）`:`读数来源：${climate.device}（自动接入的温湿度计）`;
  head.append(source);
 }
 // 超过 30 分钟没更新就在标题右边标出读数时刻，别把旧值当成当前值。
 if(latest&&Date.now()-latest.at>30*60*1000){
  const when=new Date(latest.at);
  head.append(element('span','dashboard-card-when',`${String(when.getHours()).padStart(2,'0')}:${String(when.getMinutes()).padStart(2,'0')}`));
  card.dataset.stale='true';
 }
 card.append(head);
 card.append(element('p','dashboard-card-value',
  element('strong','',value===undefined?'--':reading(value)),
  element('span','dashboard-card-unit',value===undefined?'':FIELD_UNIT[metric])));
 card.append(sparkline(series,FIELD_UNIT[metric]));
 return card;
}

/** 用电统计：全屋合计 + 每台设备分项。 */
export interface DashboardEnergy{
 devices:DashboardEnergyUsage[];
 today?:number|null;
 month?:number|null;
 /** 近 14 天的全屋日用电量（kWh）。 */
 days:{at:number;value:number}[];
}

function kwh(value:number):string{
 if(!Number.isFinite(value))return '--';
 if(value>=100)return value.toFixed(0);
 if(value>=10)return value.toFixed(1);
 return value.toFixed(2);
}

/** 用电统计卡：默认只显示今日/本月，逐台明细收在右上角「N 台设备」里。 */
function energyCard(energy:DashboardEnergy|undefined,onOpen?:((did:string)=>void)):HTMLElement{
 const card=element('article','dashboard-card dashboard-energy');
 card.dataset.metric='energy';
 const devices=energy?.devices??[];
 const head=element('header','dashboard-card-head',
  element('span','dashboard-card-label','用电统计'));
 // 逐台明细默认折叠，点右上角设备数才展开，卡片先只留两个总数。
 const list=devices.length?element('div','dashboard-energy-list'):undefined;
 if(list){
  const toggle=element('button','dashboard-energy-toggle',`${devices.length} 台设备`);
  toggle.type='button';
  toggle.dataset.focusKey='dashboard-energy-toggle';
  toggle.setAttribute('aria-expanded','false');
  toggle.title='展开每台设备的用电量';
  list.hidden=true;
  toggle.addEventListener('click',()=>{
   const open=toggle.getAttribute('aria-expanded')==='true';
   toggle.setAttribute('aria-expanded',open?'false':'true');
   toggle.title=open?'展开每台设备的用电量':'收起每台设备的用电量';
   list.hidden=open;
  });
  head.append(toggle);
 }else head.append(element('span','dashboard-card-when','暂无计量设备'));
 card.append(head);
 const today=energy?.today;
 const has=typeof today==='number';
 card.append(element('p','dashboard-card-value',
  element('strong','',has?kwh(today):'--'),
  element('span','dashboard-card-unit',has?'kWh 今日':'')));
 if(typeof energy?.month==='number')card.append(element('p','dashboard-energy-sub',`本月 ${kwh(energy.month)} kWh`));
 if(list){
  for(const device of devices.slice(0,6)){
   const row=element(onOpen?'button':'div',`dashboard-energy-row${onOpen?' dashboard-energy-row-link':''}`);
   if(onOpen)(row as HTMLButtonElement).type='button';
   row.append(element('span','dashboard-energy-name',device.name||device.model),
    element('span','dashboard-energy-value',typeof device.today==='number'?`${kwh(device.today)} kWh`:'--'));
   if(onOpen)row.addEventListener('click',()=>onOpen(device.did));
   list.append(row);
  }
  card.append(list);
 }
 card.append(sparkline(energy?.days??[],' kWh'));
 return card;
}

/** 看板清单里每台设备的开关读数与写入通道。 */
export interface DashboardDeviceState{on:boolean|null;pending?:boolean;readOnly?:boolean;source?:string;power?:string;model?:string;/** 直接写属性用的通道（首页卡片或共享设备探测到的 on）。 */binding?:{siid:number;piid:number};/** 写入要用的家庭 id（共享设备用施主家庭）。 */homeId?:string}
export interface DashboardModel{points:DashboardPoint[];devices:Device[];monitors:Device[];energy?:DashboardEnergy;water?:DashboardWater;/** 温度/湿度的来源设备（手动指定或自动接入的温湿度计）。 */climate?:{device?:string;manual?:boolean};/** 每台设备当前的开关状态，供分类清单显示和直接开关。 */deviceStates?:Record<string,DashboardDeviceState>;/** 共享设备的 did：清单里在设备名后挂「共享」标签，和家庭自有设备区分。 */sharedIds?:ReadonlySet<string>}

/** 从首页卡片状态里取设备已格式化的实时功率文案（如「12.3W」），看板清单直接复用。 */
export function cardPowerText(status:HomeCardStatus|undefined):string|undefined{
 return status?.fields?.find(field=>field.visible&&/\bW\b/i.test(field.format?.unit??'')&&/功率/.test(field.format?.label??'')&&typeof field.text==='string'&&field.text.trim())?.text.trim();
}
/** 与首页图标卡片、九宫格摄像头共用同一份在线/离线筛选偏好。 */
export type DashboardStatusFilter=DeviceStatusFilter;
export interface DashboardOptions{onRefresh?:()=>void;/** 从统计清单里点设备，直接打开它的卡片页。 */onOpenDevice?:(did:string)=>void;/** 在清单里直接开关设备（看板上的灯光/空调/插座）。 */onToggleDevice?:(did:string,on:boolean)=>void;/** 卡片显示偏好按 账号 + 家庭 存，和分屏档位一致。 */account?:string;homeId?:string;/** 「在线设备」清单里的勾选：同时控制首页设备图标卡片。 */statusFilter?:DashboardStatusFilter;onDeviceStatusFilter?:(show:DashboardStatusFilter)=>void}

/** 看板上可开关的四张统计卡片。 */
export type DashboardCard='temperature'|'humidity'|'energy'|'water';
export const dashboardCardList:readonly {id:DashboardCard;label:string}[]=[
 {id:'temperature',label:'温度'},
 {id:'humidity',label:'湿度'},
 {id:'energy',label:'用电统计'},
 {id:'water',label:'用水统计'},
];

export function dashboardCardsKey(account:string|undefined,homeId:string|undefined):string|undefined {
 if(account)return `mijia.dashboard-cards.v1:${JSON.stringify([account,homeId??''])}`;
}

/** `undefined` 表示用户还没关过任何卡片，四张全显示。 */
export function readDashboardCards(key:string|undefined):DashboardCard[]|undefined {
 if(!key)return;
 try{
  const raw=localStorage.getItem(key);
  if(raw===null)return;
  const value=JSON.parse(raw);
  if(!Array.isArray(value))return;
  return value.filter((item):item is DashboardCard=>dashboardCardList.some(card=>card.id===item));
 }catch{/* 坏数据就当没设置过，全部显示。 */}
}

export function writeDashboardCards(key:string|undefined,cards:readonly DashboardCard[]):void {
 if(key)try{localStorage.setItem(key,JSON.stringify([...cards]));}catch{/* 存不下也不影响这次显示。 */}
}


let sheet:HTMLElement|undefined;
/** 点开统计数字后的设备清单：关闭即销毁，不常驻 DOM。 */
export function closeDeviceSheet():void{sheet?.remove();sheet=undefined;}

interface DeviceSheetOptions{
 onOpen?:(did:string)=>void;
 filter?:boolean;
 status?:DashboardStatusFilter;
 onStatusChange?:(show:DashboardStatusFilter)=>void;
 states?:Record<string,DashboardDeviceState>;
 /** 共享设备 did 集合，决定名字后是否显示「共享」标签。 */
 sharedIds?:ReadonlySet<string>;
 onToggle?:(did:string,on:boolean)=>void;
 /** 清单是否允许开关：只有灯光/空调/插座传 true，在线统计和监控清单都不给开关。 */
 allowToggle?:boolean;
}
function deviceSheet(title:string,devices:Device[],options:DeviceSheetOptions={}):void{
 const {onOpen,filter=false,status,onStatusChange,states,sharedIds,onToggle}=options;
 // 「在线设备」只是统计清单：只列在线/离线和型号，不给开关；
 // 「监控」摄像头也没有开关；只有灯光/空调/插座这三类清单才显示开关。
 const showToggle=!filter&&options.allowToggle===true&&!!onToggle;
 closeDeviceSheet();
 const overlay=element('div','dashboard-sheet');
 const panel=element('section','dashboard-sheet-panel');
 panel.setAttribute('role','dialog');
 panel.setAttribute('aria-label',title);
 const count=element('span','dashboard-sheet-count',`${devices.length} 台`);
 // 不做「关闭」按钮：点遮罩、按 Esc 都能关，多一个按钮只是重复。
 panel.append(element('header','dashboard-sheet-head',
  element('h3','dashboard-sheet-title',title),
  count));
 const list=element('div','dashboard-sheet-list');
 // 清单列的是该品类下的全部设备，所以「在线」和「正在工作」分别写清楚。
 const metaText=(device:Device,on:boolean|null):string=>{
  const state=states?.[device.did];
  // 型号放在来源前面：前几版清单里「型号 · 房间 · 在线」这种一眼能认出设备的样式。
  const parts=[device.model||state?.model,state?.source??device.roomName];
  parts.push(device.online?'在线':'离线');
  if(device.online&&on!==null)parts.push(on?'正在工作':'已关闭');
  // 带功率统计的设备把实时读数一起列出来，和自己的设备/共享设备一致。
  if(state?.power)parts.push(state.power);
  return parts.filter(Boolean).join(' · ');
 };
 // 工作中 → 在线（关着）→ 离线，三级降序。
 const rankOf=(device:Device):number=>{
  if(!device.online)return 2;
  return states?.[device.did]?.on===true?0:1;
 };
 // 名称右侧挂「共享」小标签：同一张清单里自家设备和别人共享过来的设备一眼分开。
 const nameLabel=(device:Device,shared:boolean):HTMLElement=>{
  const name=element('span','dashboard-sheet-name');
  name.append(element('span','dashboard-sheet-name-text',device.name||device.model));
  if(shared)name.append(element('span','dashboard-sheet-tag','共享'));
  return name;
 };
 const rowFor=(device:Device)=>{
  const state=states?.[device.did],on=state?.on??null;
  const row=element('div','dashboard-sheet-row');
  row.dataset.online=device.online?'true':'false';
  row.dataset.rank=['working','idle','offline'][rankOf(device)];
  row.append(element('span','dashboard-sheet-dot'));
  // 名字区域单独做成按钮：点名字进设备页，右边的开关只管开关，互不干扰。
  const main=element(onOpen?'button':'div',`dashboard-sheet-main${onOpen?' dashboard-sheet-main-link':''}`);
  if(onOpen)(main as HTMLButtonElement).type='button';
  main.append(
   nameLabel(device,!!sharedIds?.has(device.did)||!!state?.source),
   element('span','dashboard-sheet-meta',metaText(device,on)));
  if(onOpen){
   main.title=`打开 ${device.name||device.model}`;
   main.addEventListener('click',()=>{
    closeDeviceSheet();
    onOpen(device.did);
   });
  }
  row.append(main);
  // 在线设备一律给开关：吊扇/风扇这类设备常常没有首页卡片读数（on=null），
  // 以前因此退化成一行「在线」，看起来像有的有开关有的没有。默认按关闭显示。
  if(showToggle&&device.online){
   const toggle=element('button',`dashboard-sheet-switch${on?' checked':''}`);
   toggle.type='button';
   toggle.setAttribute('role','switch');
   toggle.setAttribute('aria-checked',String(on));
   toggle.setAttribute('aria-label',`${device.name||device.model}：${on?'关闭':'开启'}`);
   toggle.dataset.focusKey=`dashboard-sheet-switch-${device.did}`;
   toggle.disabled=!!state?.pending||!!state?.readOnly;
   if(state?.readOnly)toggle.title='对方没有共享这台设备的控制权限';
   toggle.addEventListener('click',()=>{
    // 先本地翻状，云端写失败时下一次刷新会纠正，不用等整块看板重画。
    // 关掉后这行仍留在当前弹层里，方便点错时立刻再开回来。
    const next=!(toggle.getAttribute('aria-checked')==='true');
    toggle.setAttribute('aria-checked',String(next));
    toggle.classList.toggle('checked',next);
    toggle.setAttribute('aria-label',`${device.name||device.model}：${next?'关闭':'开启'}`);
    const meta=main.querySelector<HTMLElement>('.dashboard-sheet-meta');
    if(meta)meta.textContent=metaText(device,next);
    onToggle(device.did,next);
   });
   row.append(toggle);
  }else row.append(element('span','dashboard-sheet-state',device.online?'在线':'离线'));
  return row;
 };
 if(filter){
  // 在线/离线勾选：默认全选，勾掉哪一类就隐藏哪一类，用来快速区分在线和离线设备。
  // 只按在线状态过滤，所以这里保持原始顺序（在线在前、离线在后）。
  const ordered=[...devices].sort((first,second)=>Number(second.online)-Number(first.online));
  const onlineDevices=ordered.filter(device=>device.online);
  const offlineDevices=ordered.filter(device=>!device.online);
  const show={...(status??{online:true,offline:true})};
  const renderList=()=>{
   list.replaceChildren();
   const visible=ordered.filter(device=>device.online?show.online:show.offline);
   for(const device of visible)list.append(rowFor(device));
   if(!devices.length)list.append(element('p','dashboard-sheet-empty','这个分类下暂时没有设备。'));
   else if(!visible.length)list.append(element('p','dashboard-sheet-empty','没有符合当前筛选条件的设备。'));
   count.textContent=`${visible.length} / ${devices.length} 台`;
  };
  const filterBar=element('div','dashboard-sheet-filter');
  const toggle=(key:'online'|'offline',label:string,total:number)=>{
   const item=element('button','dashboard-sheet-filter-item');
   item.type='button';
   item.setAttribute('role','checkbox');
   const tick=element('span','dashboard-sheet-filter-tick');
   const sync=()=>{
    item.setAttribute('aria-checked',String(show[key]));
    item.classList.toggle('is-checked',show[key]);
    tick.textContent=show[key]?'✓':'';
   };
   item.append(tick,element('span','dashboard-sheet-filter-label',`${label} ${total}`));
   sync();
   item.addEventListener('click',()=>{show[key]=!show[key];sync();renderList();onStatusChange?.({...show});});
   return item;
  };
  filterBar.append(
   toggle('online','在线',onlineDevices.length),
   toggle('offline','离线',offlineDevices.length),
  );
  if(devices.length)panel.append(filterBar,list);
  else panel.append(list);
  renderList();
 }else{
  // 灯光 / 空调 / 插座清单：列出该品类下的全部设备，工作中在前、只是在线其次、离线最后。
  for(const device of [...devices].sort((first,second)=>rankOf(first)-rankOf(second)))list.append(rowFor(device));
  if(!devices.length)list.append(element('p','dashboard-sheet-empty','这个分类下暂时没有设备。'));
  panel.append(list);
 }
 overlay.append(panel);
 overlay.addEventListener('click',event=>{if(event.target===overlay)closeDeviceSheet();});
 overlay.addEventListener('keydown',event=>{if(event.key==='Escape'){event.stopPropagation();closeDeviceSheet();}});
 document.body.append(overlay);
 sheet=overlay;
 // 没有关闭按钮，直接把焦点放到第一行（名称按钮或开关）上，键盘也能操作。
 panel.tabIndex=-1;
 (list.querySelector<HTMLElement>('[data-focus-key]')??panel).focus();
}

function clock(at:number|undefined):string{
 if(!at)return '';
 const date=new Date(at),hours=String(date.getHours()).padStart(2,'0'),minutes=String(date.getMinutes()).padStart(2,'0');
 return `${hours}:${minutes}`;
}

/** 按天统计的横轴标签：月/日。 */
function day(at:number|undefined):string{
 if(!at)return '';
 const date=new Date(at);
 return `${date.getMonth()+1}/${date.getDate()}`;
}

/** 概览数字的悬停提示：自己画一个，跟卡片同一套观感，也不用等系统气泡那一秒延迟。 */
let chipTip:HTMLDivElement|undefined;
let chipTipAnchor:HTMLElement|undefined;
function hideChipTip():void{
 chipTip?.remove();
 chipTip=undefined;
 chipTipAnchor=undefined;
}
function showChipTip(anchor:HTMLElement,text:string):void{
 if(chipTip&&chipTipAnchor===anchor&&chipTip.textContent===text)return;
 hideChipTip();
 const host=document.body;
 if(!host)return;
 const tip=element('div','dashboard-chip-tip',text);
 tip.setAttribute('role','tooltip');
 host.append(tip);
 const rect=anchor.getBoundingClientRect();
 const box=tip.getBoundingClientRect();
 const gap=8;
 // 上面放得下就放上面，贴顶时翻到下面；左右也收一下，气泡不出屏。
 const above=rect.top-box.height-gap>=8;
 const center=rect.left+rect.width/2;
 const left=Math.max(8,Math.min(center-box.width/2,window.innerWidth-box.width-8));
 tip.dataset.side=above?'up':'down';
 tip.style.left=`${Math.round(left)}px`;
 tip.style.top=`${Math.round(above?rect.top-box.height-gap:rect.bottom+gap)}px`;
 // 尖角始终指向被hover的那个数字，气泡贴边挪过也不会歪。
 tip.style.setProperty('--tip-arrow-x',`${Math.round(Math.max(10,Math.min(center-left,box.width-10)))}px`);
 chipTip=tip;
 chipTipAnchor=anchor;
}
// 滚动或改窗口尺寸时气泡会跟数字错位，直接收掉。
if(typeof window!=='undefined'){
 window.addEventListener('scroll',()=>hideChipTip(),true);
 window.addEventListener('resize',()=>hideChipTip());
}

export function dashboardSection(model:DashboardModel,options:DashboardOptions={}):HTMLElement{
 hideChipTip();
 const section=element('section','dashboard');
 section.setAttribute('aria-label','数据看板');
 const last=model.points.at(-1)?.at;
 const note=element('span','dashboard-note',`每 ${BUCKET/60000} 分钟采样 · 保留 7 天${last?` · 最近 ${clock(last)}`:''}`);
 const head=element('div','dashboard-head',element('h2','dashboard-title','数据看板'),note);
 const cardsKey=dashboardCardsKey(options.account,options.homeId);
 const visibleCards=new Set<DashboardCard>(readDashboardCards(cardsKey)??dashboardCardList.map(card=>card.id));
 const cardsButton=element('button','dashboard-cards','卡片');
 cardsButton.type='button';
 cardsButton.dataset.focusKey='dashboard-cards';
 cardsButton.setAttribute('aria-haspopup','true');
 cardsButton.setAttribute('aria-expanded','false');
 head.append(cardsButton);
 let cardsMenu:HTMLElement|undefined,closeCardsMenu=()=>{};
 const cardsMenuClosed=()=>{if(!cardsMenu)return;const node=cardsMenu;cardsMenu=undefined;closeCardsMenu();closeCardsMenu=()=>{};node.remove();cardsButton.setAttribute('aria-expanded','false');cardsButton.classList.remove('is-open');};
 cardsButton.addEventListener('click',()=>{
  if(cardsMenu){cardsMenuClosed();return;}
  const menu=element('div','dashboard-cards-menu');
  menu.setAttribute('role','menu');
  menu.setAttribute('aria-label','显示的卡片');
  for(const card of dashboardCardList){
   const item=element('button','dashboard-cards-item');
   item.type='button';
   item.setAttribute('role','menuitemcheckbox');
   const tick=element('span','dashboard-cards-tick');
   tick.setAttribute('aria-hidden','true');
   item.append(tick,element('span','dashboard-cards-label',card.label));
   const sync=()=>{
    const on=visibleCards.has(card.id);
    item.setAttribute('aria-checked',String(on));
    item.classList.toggle('is-checked',on);
    tick.textContent=on?'✓':'';
   };
   sync();
   item.addEventListener('click',()=>{
    if(visibleCards.has(card.id))visibleCards.delete(card.id);
    else visibleCards.add(card.id);
    writeDashboardCards(cardsKey,dashboardCardList.map(entry=>entry.id).filter(id=>visibleCards.has(id)));
    sync();
    drawCards();
   });
   menu.append(item);
  }
  menu.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();cardsMenuClosed();cardsButton.focus({preventScroll:true});}});
  head.append(menu);
  cardsMenu=menu;
  cardsButton.setAttribute('aria-expanded','true');
  cardsButton.classList.add('is-open');
  closeCardsMenu=dismissOutsideMenu(cardsButton,menu,cardsMenuClosed);
  menu.querySelector<HTMLButtonElement>('.dashboard-cards-item')?.focus({preventScroll:true});
 });
 if(options.onRefresh){
  const refresh=element('button','dashboard-refresh','立即刷新');
  refresh.type='button';
  refresh.dataset.focusKey='dashboard-refresh';
  refresh.addEventListener('click',()=>options.onRefresh!());
  head.append(refresh);
 }
 section.append(head);
 const counts=overviewCounts(model.devices,model.monitors.length);
 // 概览数字只报「正在工作」的台数；点开清单时列该品类下的全部设备，
 // 并按「工作中 → 在线（关着）→ 离线」降序排。
 const working=(device:Device)=>device.online&&model.deviceStates?.[device.did]?.on===true;
 const allLights=model.devices.filter(isLight);
 const allAirs=model.devices.filter(isAir);
 const allPlugs=model.devices.filter(isPlug);
 const lights=allLights.filter(working);
 const airs=allAirs.filter(working);
 const plugs=allPlugs.filter(working);
 // 摄像头没有开关，在线就等于在工作，所以监控只数在线的。
 const monitorsOn=model.monitors.filter(device=>device.online);
 const overview=element('div','dashboard-overview');
 // 有设备时整块可点，展开清单；一台都没有就只是数字。
 type ChipKind='filter'|'category';
 const chip=(label:string,value:string,extra:string,devices:Device[],kind:ChipKind,allowToggle=false)=>{
  const node=element(devices.length?'button':'div','dashboard-chip',
   element('span','dashboard-chip-label',label),element('strong','',value));
  if(extra)node.append(element('span','dashboard-chip-extra',extra));
  if(devices.length){
   const heading=label;
   const tipText=`查看${label}列表`;
   (node as HTMLButtonElement).type='button';
   node.dataset.focusKey=`dashboard-chip-${label}`;
   node.setAttribute('aria-label',`${label} ${value}${extra}，${tipText}`);
   // 原生 title 的气泡是系统方框，跟界面不搭，这里改用自绘提示。
   node.addEventListener('pointerenter',()=>showChipTip(node,tipText));
   node.addEventListener('pointerleave',hideChipTip);
   node.addEventListener('focus',()=>showChipTip(node,tipText));
   node.addEventListener('blur',hideChipTip);
   node.addEventListener('click',()=>{
    hideChipTip();
    deviceSheet(heading,devices,{onOpen:options.onOpenDevice,filter:kind==='filter',status:options.statusFilter,onStatusChange:options.onDeviceStatusFilter,states:model.deviceStates,sharedIds:model.sharedIds,onToggle:options.onToggleDevice,allowToggle});
   });
  }
  return node;
 };
 overview.append(
  chip('在线设备',String(counts.online),`/ ${counts.total} 台`,model.devices,'filter'),
  chip('灯光',String(lights.length),'台工作中',allLights,'category',true),
  chip('空调',String(airs.length),'台工作中',allAirs,'category',true),
  chip('插座',String(plugs.length),'台工作中',allPlugs,'category',true),
  chip('监控',String(monitorsOn.length),'台工作中',model.monitors,'category'),
 );
 section.append(overview);
 const grid=element('div','dashboard-grid');
 const cardsEmpty=element('p','dashboard-cards-empty','四张统计卡片都收起来了。点右上角「卡片」可以重新打开。');
 const drawCards=()=>{
  grid.replaceChildren();
  for(const card of dashboardCardList){
   if(!visibleCards.has(card.id))continue;
   if(card.id==='energy')grid.append(energyCard(model.energy,options.onOpenDevice));
   else if(card.id==='water')grid.append(waterCard(model.water,options.onOpenDevice));
   else grid.append(metricCard(card.id,model.points,model.climate));
  }
  grid.hidden=!grid.childElementCount;
  cardsEmpty.hidden=!!grid.childElementCount;
 };
 drawCards();
 section.append(grid,cardsEmpty);
 return section;
}
