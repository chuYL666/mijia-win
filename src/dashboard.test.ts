import {beforeEach,expect,it} from 'vitest';
import {appendPoint,clearPoints,collectMetrics,latestValue,loadPoints,metricSeries,overviewCounts} from './dashboard';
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

it('aggregates only live readings with a recognised unit',()=>{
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
it('keeps water quality and weight separate from percentages',()=>{
 const metrics=collectMetrics([status([field('水质','ppm',9),field('体重','kg',60.4)])]);
 expect(metrics.tds).toBe(9);
 expect(metrics.weight).toBe(60.4);
 expect(metrics.humidity).toBeUndefined();
});
it('samples once per two minute bucket and keeps the newest values',()=>{
 // 对齐到桶边界，否则 base+1s 可能跨桶，用例会随运行时刻随机失败。
 const base=Math.floor(Date.now()/120_000)*120_000;
 appendPoint('home',{at:base,temperature:20},base);
 appendPoint('home',{at:base+1_000,temperature:21,power:5},base+1_000);
 const points=loadPoints('home');
 expect(points.length).toBe(1);
 expect(points[0].temperature).toBe(21);
 expect(points[0].power).toBe(5);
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
 expect(overviewCounts(devices,2)).toEqual({online:2,total:3,lights:1,airs:1,monitors:2});
});
