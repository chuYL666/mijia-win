import './ui/dashboard.css';
import {element} from './ui/dom';
import type {Device,HomeCardStatus} from './types';

/** 一条采样点只包含当场读到的字段，缺项留空，不做插值。 */
export interface DashboardPoint{at:number;temperature?:number;humidity?:number;power?:number;tds?:number;weight?:number}
export type DashboardMetric='temperature'|'humidity'|'power'|'tds'|'weight';
const METRICS:readonly DashboardMetric[]=['temperature','humidity','power','tds','weight'];
const FIELD_LABEL:Record<DashboardMetric,string>={temperature:'温度',humidity:'湿度',power:'功率',tds:'水质',weight:'体重'};
const FIELD_UNIT:Record<DashboardMetric,string>={temperature:'°C',humidity:'%',power:'W',tds:'ppm',weight:'kg'};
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
export interface DashboardHistory{
 fetchedAt:number;
 temperature:DashboardSample[];
 humidity:DashboardSample[];
 power:DashboardSample[];
 tds:DashboardSample[];
 weight:DashboardSample[];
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
   const value=metric==='power'?total:metric==='weight'?Math.max(...values):total/values.length;
   byBucket.set(at,{...(byBucket.get(at)??{at}),[metric]:Math.round(value*10)/10});
  }
 }
 const merged=[...byBucket.values()].sort((a,b)=>a.at-b.at).slice(-MAX_POINTS);
 store[homeId]=merged;writeStore(store);
 return merged;
}

/** 温度、湿度、功率、水质、体重只认带单位的读数，聚合时取平均/求和。
 *  实时观测读失败时后端会退回云端缓存，这类字段 `live` 为 false 但值仍然真实，
 *  所以这里不再要求 live，否则整块看板会一直显示「--」。 */
export function collectMetrics(statuses:HomeCardStatus[]|undefined):Omit<DashboardPoint,'at'>{
 const temperatures:number[]=[],humidities:number[]=[],powers:number[]=[],tds:number[]=[],weights:number[]=[];
 for(const status of statuses??[]){
  for(const field of status.fields??[]){
   if(!valid(field.value))continue;
   const unit=(field.format?.unit??'').toLowerCase();
   const label=field.format?.label??'';
   if(unit==='celsius'||unit==='°c'||unit==='℃')temperatures.push(field.value);
   else if(field.format?.percentage||unit==='%'||unit==='percentage'){if(/湿/.test(label))humidities.push(field.value);}
   else if(unit==='watt'||unit==='w')powers.push(field.value);
   else if(unit==='ppm')tds.push(field.value);
   else if(unit==='kg')weights.push(field.value);
  }
 }
 const average=(values:number[])=>values.length?Math.round(values.reduce((sum,value)=>sum+value,0)/values.length*10)/10:undefined;
 return {
  temperature:average(temperatures),
  humidity:average(humidities),
  power:powers.length?Math.round(powers.reduce((sum,value)=>sum+value,0)*10)/10:undefined,
  tds:average(tds),
  weight:weights.length?Math.round(Math.max(...weights)*10)/10:undefined,
 };
}
export function metricSeries(points:DashboardPoint[],metric:DashboardMetric,limit=24):number[]{
 const values=points.map(point=>point[metric]).filter(valid);
 return values.slice(-limit);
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
/** 概览只统计账号里真实存在的设备，不做推测。 */
export function overviewCounts(devices:Device[],monitorCount:number){
 const online=devices.filter(device=>device.online).length;
 const lights=devices.filter(device=>/\.light\.|\.light$|:light:/.test(`${device.model}:${device.specType??''}`)).length;
 const airs=devices.filter(device=>/air-conditioner|airconditioner|\.acpartner\./.test(`${device.specType??''}:${device.model}`)).length;
 return {online,total:devices.length,lights,airs,monitors:monitorCount};
}

function sparkline(values:number[]):HTMLElement{
 const chart=element('div','dashboard-spark');
 if(values.length<2){
  chart.dataset.empty='true';
  // 一个点就已经存下了，差的只是「再来一个点」——按实际间隔提示，别吓人。
  chart.append(element('span','dashboard-spark-hint',values.length?`再等 ${BUCKET/60000} 分钟出趋势`:'正在读取当前读数'));
  return chart;
 }
 const max=Math.max(...values),min=Math.min(...values),span=Math.max(max-min,0.0001);
 for(const value of values){
  const bar=element('i','dashboard-spark-bar');
  bar.style.height=`${Math.max(6,Math.round((value-min)/span*100))}%`;
  chart.append(bar);
 }
 return chart;
}

function metricCard(metric:DashboardMetric,points:DashboardPoint[]):HTMLElement{
 const latest=latestSample(points,metric);
 const value=latest?.value;
 const series=metricSeries(points,metric);
 const card=element('article','dashboard-card');
 card.dataset.metric=metric;
 const head=element('header','dashboard-card-head',element('span','dashboard-card-label',FIELD_LABEL[metric]));
 // 超过 30 分钟没更新就在标题右边标出读数时刻，别把旧值当成当前值。
 if(latest&&Date.now()-latest.at>30*60*1000){
  const when=new Date(latest.at);
  head.append(element('span','dashboard-card-when',`${String(when.getHours()).padStart(2,'0')}:${String(when.getMinutes()).padStart(2,'0')}`));
  card.dataset.stale='true';
 }
 card.append(head);
 card.append(element('p','dashboard-card-value',
  element('strong','',value===undefined?'--':String(value)),
  element('span','dashboard-card-unit',value===undefined?'':FIELD_UNIT[metric])));
 card.append(sparkline(series));
 return card;
}

export interface DashboardModel{points:DashboardPoint[];counts:ReturnType<typeof overviewCounts>}
export interface DashboardOptions{onRefresh?:()=>void}

function clock(at:number|undefined):string{
 if(!at)return '';
 const date=new Date(at),hours=String(date.getHours()).padStart(2,'0'),minutes=String(date.getMinutes()).padStart(2,'0');
 return `${hours}:${minutes}`;
}

export function dashboardSection(model:DashboardModel,options:DashboardOptions={}):HTMLElement{
 const section=element('section','dashboard');
 section.setAttribute('aria-label','数据看板');
 const last=model.points.at(-1)?.at;
 const note=element('span','dashboard-note',`每 ${BUCKET/60000} 分钟采样 · 保留 7 天${last?` · 最近 ${clock(last)}`:''}`);
 const head=element('div','dashboard-head',element('h2','dashboard-title','数据看板'),note);
 if(options.onRefresh){
  const refresh=element('button','dashboard-refresh','立即刷新');
  refresh.type='button';
  refresh.dataset.focusKey='dashboard-refresh';
  refresh.addEventListener('click',()=>options.onRefresh!());
  head.append(refresh);
 }
 section.append(head);
 const counts=model.counts;
 const overview=element('div','dashboard-overview');
 const chip=(label:string,value:string,extra?:string)=>{
  const node=element('div','dashboard-chip',element('span','dashboard-chip-label',label),element('strong','',value));
  if(extra)node.append(element('span','dashboard-chip-extra',extra));
  return node;
 };
 overview.append(
  chip('在线设备',String(counts.online),`/ ${counts.total} 台`),
  chip('灯光',String(counts.lights),'台'),
  chip('空调',String(counts.airs),'台'),
  chip('监控',String(counts.monitors),'台'),
 );
 section.append(overview);
 const grid=element('div','dashboard-grid');
 for(const metric of METRICS)grid.append(metricCard(metric,model.points));
 section.append(grid);
 return section;
}
