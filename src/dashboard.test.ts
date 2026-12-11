import {beforeEach,expect,it} from 'vitest';
import {appendPoint,cardPowerText,clearPoints,collectMetrics,dashboardCardsKey,latestSample,latestValue,loadPoints,mergeHistory,metricSeries,overviewCounts,readDashboardCards,writeDashboardCards} from './dashboard';
import type {Device,HomeCardStatus} from './types';

function stubStorage(){
 const map=new Map<string,string>();
 Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
  getItem:(key:string)=>map.get(key)??null,
  setItem:(key:string,value:string)=>{map.set(key,String(value));},
  removeItem:(key:string)=>{map.delete(key);},
  clear:()=>map.clear(),
 }});
}
beforeEach(()=>{stubStorage();clearPoints('home');});

function field(label:string,unit:string,value:number,extra:Partial<{live:boolean;percentage:boolean}>={}){
 return {id:`${label}:${value}`,value,text:String(value),writable:false,visible:true,live:extra.live!==false,
  format:{kind:'number',label,options:[],unit,precision:1,min:null,max:null,integral:false,percentage:!!extra.percentage},gates:[]};
}
const status=(fields:ReturnType<typeof field>[])=>({did:'d',text:'',revision:0,readStartedAt:0,fields} as unknown as HomeCardStatus);

it('aggregates readings even when the live read fell back to the cloud cache',()=>{
 const metrics=collectMetrics([
  status([field('温度','celsius',27.3),field('湿度','',89,{percentage:true}),field('功率','watt',12.3)]),
  status([field('温度','celsius',26.1),field('功率','watt',7.7),field('电量','percentage',50,{live:false})]),
 ]);
 expect(metrics.temperature).toBe(26.7);
 expect(metrics.humidity).toBe(89);
 expect(metrics.power).toBe(20);
 expect(metrics.tds).toBeUndefined();
 expect(metrics.weight).toBeUndefined();
});
it('picks the formatted live watt text for a device sheet row',()=>{
 const plug=status([field('功率','W',12.3)]);
 plug.fields![0].text='12.3W';
 expect(cardPowerText(plug)).toBe('12.3W');
 // 电压等非功率字段不该被当成实时功率显示。
 const other=status([field('电压','V',220)]);other.fields![0].text='220V';
 expect(cardPowerText(other)).toBeUndefined();
 expect(cardPowerText(undefined)).toBeUndefined();
});
it('accepts cached fields that are not marked live',()=>{
 const metrics=collectMetrics([status([field('相对湿度','',45,{percentage:true,live:false})])]);
 expect(metrics.humidity).toBe(45);
});
it('keeps water usage separate from percentages',()=>{
 const metrics=collectMetrics([status([field('用水量','L',12)])]);
 expect(metrics.water).toBe(12);
 expect(metrics.humidity).toBeUndefined();
});
it('samples once per two minute bucket and keeps the newest values',()=>{
 // 对齐到桶边界，否则 base+1s 可能跨桶，用例会随运行时刻随机失败。
 const base=Math.floor(Date.now()/120_000)*120_000;
 appendPoint('home',{at:base,temperature:20},base);
 appendPoint('home',{at:base+1_000,temperature:21,humidity:44},base+1_000);
 const points=loadPoints('home');
 expect(points.length).toBe(1);
 expect(points[0].temperature).toBe(21);
 expect(points[0].humidity).toBe(44);
 appendPoint('home',{at:base+120_000,temperature:22},base+120_000);
 expect(loadPoints('home').map(point=>point.temperature)).toEqual([21,22]);
});
it('keeps earlier readings in the bucket when the metric is missing this time',()=>{
 const base=Math.floor(Date.now()/120_000)*120_000;
 appendPoint('home',{at:base,temperature:20,humidity:50},base);
 appendPoint('home',{at:base+1_000,temperature:21},base+1_000);
 appendPoint('home',{at:base+2_000},base+2_000);
 const [point]=loadPoints('home');
 expect(point.temperature).toBe(21);
 expect(point.humidity).toBe(50);
});
it('drops samples older than the retention window',()=>{
 const now=Date.now();
 appendPoint('home',{at:now-8*24*60*60*1000,temperature:1},now-8*24*60*60*1000);
 expect(loadPoints('home')).toEqual([]);
});
it('merges cloud history into local two minute buckets',()=>{
 const now=Math.floor(Date.now()/120_000)*120_000;
 const secs=(ms:number)=>Math.floor(ms/1000);
 const points=mergeHistory('home',{
  fetchedAt:secs(now),
  temperature:[{at:secs(now-240_000),value:20},{at:secs(now-240_000)+30,value:22}],
  humidity:[{at:secs(now-120_000),value:50}],
  water:[],waterDevices:[],energyToday:null,energyMonth:null,energyDays:[],energy:[],warnings:[],
 },now);
 expect(points.map(point=>point.at)).toEqual([now-240_000,now-120_000]);
 expect(points[0].temperature).toBe(21);
 expect(points[1].humidity).toBe(50);
 expect(latestValue(points,'temperature')).toBe(21);
 expect(latestSample(points,'temperature')?.at).toBe(now-240_000);
});
it('keeps local samples and never merges daily water totals into minute buckets',()=>{
 const now=Math.floor(Date.now()/120_000)*120_000;
 appendPoint('home',{at:now,temperature:30},now);
 const secs=(ms:number)=>Math.floor(ms/1000);
 const points=mergeHistory('home',{
  fetchedAt:secs(now),
  temperature:[],humidity:[],
  water:[{at:secs(now),value:12.4},{at:secs(now)+40,value:13.2}],
  waterDevices:[],
  energyToday:null,energyMonth:null,energyDays:[],energy:[],
  warnings:[],
 },now);
 expect(points.length).toBe(1);
 expect(points[0].temperature).toBe(30);
 expect(points[0].water).toBeUndefined();
});
it('reports the latest value and a bounded series',()=>{
 const points=[{at:1,temperature:20},{at:2,temperature:21},{at:3,power:3}];
 expect(latestValue(points,'temperature')).toBe(21);
 expect(latestValue(points,'power')).toBe(3);
 expect(latestValue(points,'humidity')).toBeUndefined();
 expect(metricSeries(points,'temperature',1)).toEqual([21]);
});
it('counts only devices that actually exist',()=>{
 const devices=[
  {did:'1',name:'灯',model:'yeelink.light.ble1',specType:'urn:miot-spec-v2:device:light:0000A001:x:1',online:true},
  {did:'2',name:'空调',model:'xiaomi.aircondition.mt5',specType:'urn:miot-spec-v2:device:air-conditioner:0000A004:x:1',online:false},
  {did:'3',name:'插座',model:'cuco.plug.v3',specType:'urn:miot-spec-v2:device:outlet:0000A002:x:1',online:true},
 ] as unknown as Device[];
 expect(overviewCounts(devices,2)).toEqual({online:2,total:3,lights:1,airs:1,plugs:1,monitors:2});
});
it('remembers which dashboard cards the user turned off, per account and home',()=>{
 stubStorage();
 const key=dashboardCardsKey('u1','home-a');
 expect(readDashboardCards(key)).toBeUndefined();
 writeDashboardCards(key,['temperature','water']);
 expect(readDashboardCards(key)).toEqual(['temperature','water']);
 expect(readDashboardCards(dashboardCardsKey('u2','home-a'))).toBeUndefined();
 // 坏数据 / 不认识的卡片名都要当没设置处理，否则看板会整块空掉。
 localStorage.setItem(key!,'{"nope":1}');
 expect(readDashboardCards(key)).toBeUndefined();
 localStorage.setItem(key!,'["temperature","nope"]');
 expect(readDashboardCards(key)).toEqual(['temperature']);
});
