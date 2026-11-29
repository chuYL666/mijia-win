import {detailServices} from '../appliance-details';
import type {DevicePanel} from '../types';

/** 一型号一实现：公开 Spec 里有的服务就显示，没有的整块不出现。 */
export type ScaleFamily='multi-user'|'body-fat'|'body-weight'|'unknown';

export interface ScaleCapability{
 weight:boolean;
 bodyComposition:boolean;
 history:boolean;
 claim:boolean;
 family:ScaleFamily;
}

export interface ScaleMetric{label:string;text:string;unit:string}

export interface ScaleMeasurement{
 key:string;
 time:number;
 weight:number;
 userId:string|null;
 metrics:ScaleMetric[];
}

export interface ScaleMember{id:string;label:string;height:number|null;weight:number|null}

const weightKeys=['weight','bodyweight','weightvalue','realweight','currentweight'];
const timeKeys=['time','timestamp','ts','measuretime','measuretimestamp','date','createdat','updatedat'];
const userKeys=['userid','uid','user','userindex','memberid','member'];
const unitGrams=/^(g|gram|grams|克)$/;

const compositionLabels:Record<string,string>={
 bmi:'BMI',bfr:'体脂率',bodyfat:'体脂率',bodyfatrate:'体脂率',fatrate:'体脂率',
 muscle:'肌肉量',musclemass:'肌肉量',moisture:'水分',moisturerate:'水分',
 water:'水分',waterrate:'水分',bodywater:'水分',bodywaterrate:'水分',
 visceral:'内脏脂肪',visceralfat:'内脏脂肪',visceralfatrate:'内脏脂肪',
 bodyscore:'身体得分',score:'身体得分',bodyage:'身体年龄',
 bonemass:'骨量',bone:'骨量',bmr:'基础代谢',basalmetabolism:'基础代谢',protein:'蛋白质',
};
const percentLabels=new Set(['体脂率','水分','蛋白质']);

function normalize(key:string):string{
 return key.toLowerCase().replace(/[\s_-]+/g,'');
}

function labelOf(key:string):string|undefined{
 return compositionLabels[normalize(key)];
}

function numberFrom(value:unknown):number|undefined{
 if(typeof value==='number')return Number.isFinite(value)?value:undefined;
 if(typeof value!=='string')return;
 const text=value.trim();
 if(!/^-?[\d.]+$/.test(text))return;
 const number=Number(text);
 return Number.isFinite(number)?number:undefined;
}

function timeFrom(record:Record<string,unknown>):number{
 for(const [key,value] of Object.entries(record)){
  if(!timeKeys.includes(normalize(key)))continue;
  const number=numberFrom(value);
  if(number===undefined||number<=0)continue;
  // 毫秒时间戳在蓝牙负载里很常见，统一换成秒。
  return Math.round(number>=1e12?number/1000:number);
 }
 return 0;
}

function userFrom(record:Record<string,unknown>):string|null{
 for(const [key,value] of Object.entries(record)){
  if(!userKeys.includes(normalize(key)))continue;
  if(typeof value==='number'&&Number.isFinite(value))return String(value);
  if(typeof value==='string'&&value.trim())return value.trim();
 }
 return null;
}

function inGrams(record:Record<string,unknown>,value:number):boolean{
 const unit=record['unit']??record['weightUnit']??record['weight-unit'];
 if(typeof unit==='string'&&unitGrams.test(normalize(unit)))return true;
 // 整数且超过 200 的读数按克处理：人体体重不会以 kg 整数到这个量级。
 return value>=200&&Number.isInteger(value);
}

function measurementFrom(record:Record<string,unknown>):ScaleMeasurement|undefined{
 const weightKey=Object.keys(record).find(key=>weightKeys.includes(normalize(key)));
 if(!weightKey)return;
 const raw=numberFrom(record[weightKey]);
 if(raw===undefined||raw<=0)return;
 const weight=inGrams(record,raw)?raw/1000:raw;
 if(weight<1||weight>500)return;
 const time=timeFrom(record);
 const userId=userFrom(record);
 const metrics:ScaleMetric[]=[];
 for(const [key,value] of Object.entries(record)){
  const label=labelOf(key);
  if(!label||label==='体重')continue;
  const number=numberFrom(value);
  if(number===undefined||number<=0)continue;
  if(metrics.some(metric=>metric.label===label))continue;
  metrics.push({
   label,
   text:Number.isInteger(number)?String(number):number.toFixed(1),
   unit:percentLabels.has(label)?'%':label==='基础代谢'?'kcal':'',
  });
 }
 return {key:`${time}:${userId??'-'}:${weight.toFixed(1)}`,time,weight,userId,metrics};
}

function walkMeasurements(node:unknown,into:Map<string,ScaleMeasurement>,depth:number):void{
 if(node===null||node===undefined||depth>3)return;
 if(Array.isArray(node)){
  for(const item of node)walkMeasurements(item,into,depth+1);
  return;
 }
 if(typeof node==='object'){
  const record=node as Record<string,unknown>;
  const measurement=measurementFrom(record);
  if(measurement){
   into.set(measurement.key,measurement);
   return;
  }
  for(const value of Object.values(record))walkMeasurements(value,into,depth+1);
  return;
 }
 if(typeof node==='string'&&/^[{[]/.test(node.trim())){
  try{walkMeasurements(JSON.parse(node),into,depth+1);}catch{/* opaque firmware blob */}
 }
}

function hexText(raw:string):string{
 const bytes=raw.replace(/\s+/g,'').match(/../g);
 if(!bytes)return '';
 return bytes.map(pair=>String.fromCharCode(Number.parseInt(pair,16))).join('').replace(/\0+$/,'');
}

/** 离线记录／在线负载没有统一格式，按 JSON、十六进制和 key:value 三种形态读取。 */
export function payloadMeasurements(text:string|undefined,into:Map<string,ScaleMeasurement>=new Map(),depth=0):Map<string,ScaleMeasurement>{
 const raw=(text??'').trim();
 if(!raw||depth>2)return into;
 if(/^[{[]/.test(raw)){
  try{walkMeasurements(JSON.parse(raw),into,depth);}catch{/* firmware blob */}
  return into;
 }
 if(/^[0-9a-fA-F\s]{16,}$/.test(raw)&&/[a-fA-F]/.test(raw)){
  const decoded=hexText(raw);
  if(decoded&&/[\x20-\x7e]/.test(decoded))payloadMeasurements(decoded,into,depth+1);
  return into;
 }
 const record:Record<string,unknown>={};
 for(const pair of raw.split(/[;&,\n]/)){
  const match=pair.match(/^\s*"?([A-Za-z_\- ]+)"?\s*[:=]\s*(-?[\d.]+)\s*$/);
  if(match)record[match[1]!]=Number(match[2]);
 }
 if(Object.keys(record).length)walkMeasurements(record,into,depth+1);
 else if(/^-?[\d.]+$/.test(raw))into.set(`0:-:${raw}`,{key:`0:-:${raw}`,time:0,weight:Number(raw),userId:null,metrics:[]});
 return into;
}

/** 设备自己登记的用户槽位，用来判断一条称重是否已经有主。 */
function collectMembers(node:unknown,into:Map<string,ScaleMember>,depth:number):void{
 if(node===null||node===undefined||depth>3)return;
 if(Array.isArray(node)){
  for(const item of node)collectMembers(item,into,depth+1);
  return;
 }
 if(typeof node!=='object')return;
 const record=node as Record<string,unknown>;
 const id=userFrom(record);
 if(id){
  const label=['name','nickname','username','userName','remark']
   .map(key=>record[key])
   .find((value):value is string=>typeof value==='string'&&!!value.trim());
  const number=(key:string)=>numberFrom(record[key])??null;
  const height=number('height')??number('user-height')??number('userHeight');
  const weight=number('weight')??number('user-weight')??number('userWeight');
  if(!into.has(id))into.set(id,{id,label:label?.trim()||`成员 ${into.size+1}`,height,weight});
  return;
 }
 for(const value of Object.values(record))collectMembers(value,into,depth+1);
}

export function scaleMembers(panel:DevicePanel|undefined):ScaleMember[]{
 const members=new Map<string,ScaleMember>();
 for(const service of detailServices(panel)){
  for(const property of service.properties){
   if(!['userinfolist','userlist','memberlist'].includes(normalize(property.name)))continue;
   if(typeof property.value!=='string'||!property.value.trim())continue;
   let text=property.value.trim();
   if(!/^[{[]/.test(text)&&/^[0-9a-fA-F\s]{16,}$/.test(text))text=hexText(text);
   try{collectMembers(JSON.parse(text),members,0);}catch{/* 未公开的负载格式 */}
  }
 }
 return [...members.values()].slice(0,8);
}

export function scaleCapabilities(panel:DevicePanel|undefined):ScaleCapability{
 const services=detailServices(panel);
 const names=new Set<string>(),serviceNames=new Set<string>();
 for(const service of services){
  serviceNames.add(service.name);
  for(const property of service.properties)names.add(property.name);
 }
 const has=(...list:string[])=>list.some(name=>names.has(name));
 const weight=has('body-weight','weight','weight-value','real-weight','weight-data','upload-weight','weight-impedance-pulse');
 const bodyComposition=serviceNames.has('body-composition')||
  has('body-composition','hbp','body-fat-rate','body-fat','bmi','muscle-mass','body-score','visceral-fat','basal-metabolism');
 const claim=serviceNames.has('user-management')||has('userinfolist','report-offline-data','user-id','user-list');
 const family:ScaleFamily=claim&&weight?'multi-user':bodyComposition?'body-fat':weight?'body-weight':'unknown';
 return {weight,bodyComposition,history:weight||bodyComposition,claim,family};
}

export function familyLabel(family:ScaleFamily):string{
 return family==='multi-user'?'多成员体脂秤':family==='body-fat'?'体脂秤':family==='body-weight'?'体重秤':'未公开读数';
}
