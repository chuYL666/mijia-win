import type {Device,DevicePanel,Property,ScaleRecord} from '../types';
import {detailServices} from '../appliance-details';
import {numericValue} from '../panel-layout';
import {element,button} from './dom';
import {missingReadingText} from '../logic';

interface ScaleReading { label:string; text:string; unit:string; }

const readings:[RegExp,string][]=[
 [/^weight$|^body-weight$|^weight-value$|^real-weight$|^weight-data$/,'体重'],
 [/^bmi$/,'BMI'],
 [/body-?fat|^bfr$/,'体脂率'],
 [/muscle/,'肌肉量'],
 [/body-score|^score$/,'身体得分'],
 [/body-age/,'身体年龄'],
 [/bone-mass|^bone$/,'骨量'],
 [/body-water|water-content|^water$/,'水分'],
 [/visceral-fat|^visceral$/,'内脏脂肪'],
 [/basal-metabolism|^bmr$/,'基础代谢'],
 [/protein/,'蛋白质'],
];

function labelFor(name:string):string|undefined{
 const key=name.toLowerCase();
 return readings.find(([pattern])=>pattern.test(key))?.[1];
}

function formatValue(name:string,value:number):ScaleReading|undefined{
 const label=labelFor(name);
 if(!label||!Number.isFinite(value)||value<0)return;
 // Gram-based scales report the measurement in grams while the app speaks kg.
 if(label==='体重'&&value>=200)return{label,text:(value/1000).toFixed(1),unit:'kg'};
 if(label==='体重')return{label,text:Number.isInteger(value)?String(value):value.toFixed(1),unit:'kg'};
 const suffix=label==='体脂率'||label==='水分'||label==='蛋白质'?'%':'';
 const text=Number.isInteger(value)?String(value):value.toFixed(1);
 return {label,text,unit:suffix};
}

function format(property:Property):ScaleReading|undefined{
 const value=numericValue(property);
 if(value===undefined||!Number.isFinite(value)||value<0)return;
 const unit=(property.unit??'').toLowerCase();
 const label=labelFor(property.name)??property.name;
 if(unit==='gram')return{label,text:(value/1000).toFixed(1),unit:'kg'};
 const suffix=unit==='celsius'?'℃':unit==='percentage'?'%':unit==='kilogram'||unit==='kilogram-per-square-meter'||unit==='kg'?'kg':'';
 return {label,text:Number.isInteger(value)?String(value):value.toFixed(1),unit:suffix};
}

function addReading(name:string,value:number,into:Map<string,ScaleReading>):void{
 const reading=formatValue(name,value);
 if(reading&&!into.has(reading.label))into.set(reading.label,reading);
}

function walk(node:unknown,into:Map<string,ScaleReading>,depth:number):void{
 if(node===null||node===undefined||depth>3)return;
 if(Array.isArray(node)){for(const item of node)walk(item,into,depth+1);return;}
 if(typeof node==='object'){
  for(const [key,value]of Object.entries(node as Record<string,unknown>)){
   if(typeof value==='number')addReading(key,value,into);
   else if(typeof value==='string'&&/^-?[\d.]+$/.test(value.trim()))addReading(key,Number(value),into);
   else walk(value,into,depth+1);
  }
  return;
 }
 if(typeof node==='string'&&/^[{[]/.test(node.trim())){
  try{walk(JSON.parse(node),into,depth+1);}catch{/* opaque frame */}
 }
}

/** The S400 publishes its measurement as an opaque BLE payload string, so the
 * page reads whatever shape the firmware sends instead of demanding one. */
export function payloadReadings(text:string|undefined,into:Map<string,ScaleReading>,depth=0):void{
 const raw=(text??'').trim();
 if(!raw||depth>2)return;
 if(/^[{[]/.test(raw)){
  try{
   walk(JSON.parse(raw),into,depth);
   return;
  }catch{
   return;
  }
 }
 // A hex dump of a JSON or "<key>:<value>" payload is common on Bluetooth models.
 if(/^[0-9a-fA-F\s]{8,}$/.test(raw)&&/[a-fA-F]/.test(raw)){
  const bytes=raw.replace(/\s+/g,'').match(/../g);
  if(bytes){
   const decoded=bytes.map(pair=>String.fromCharCode(Number.parseInt(pair,16))).join('').replace(/\0+$/,'');
   if(/[\x20-\x7e]/.test(decoded))payloadReadings(decoded,into,depth+1);
  }
  return;
 }
 for(const pair of raw.split(/[;&,\n]/)){
  const match=pair.match(/^\s*"?([A-Za-z_\- ]+)"?\s*[:=]\s*(-?[\d.]+)\s*$/);
  if(!match)continue;
  addReading(match[1],Number(match[2]),into);
 }
 if(/^-?[\d.]+$/.test(raw))addReading('weight',Number(raw),into);
}

export function scaleReadings(panel:DevicePanel|undefined):ScaleReading[]{
 const found=new Map<string,ScaleReading>();
 const payload=new Map<string,ScaleReading>();
 for(const service of detailServices(panel)){
  if(service.name==='user-management'||service.name==='device-information')continue;
  for(const property of service.properties){
   if(property.unsupportedReason)continue;
   const name=property.name;
   if(name.includes('battery')||name.startsWith('user-'))continue;
   if(name==='weight-data'||name==='body-composition'||name==='report-offline-data'){
    const text=typeof property.value==='string'?property.value:undefined;
    payloadReadings(text,payload);
    continue;
   }
   if(!/^(u?int(8|16|32|64)|float|double)$/.test(property.format))continue;
   const reading=format(property);
   if(reading&&!found.has(reading.label))found.set(reading.label,reading);
  }
 }
 for(const [label,reading]of payload)if(!found.has(label))found.set(label,reading);
 const ordered=[...found.values()];
 const weight=ordered.find(reading=>reading.label==='体重');
 return (weight?[weight,...ordered.filter(reading=>reading!==weight)]:ordered).slice(0,6);
}

/** Weighings come from the account's health records, which is the only place a
 * Bluetooth scale's numbers exist for a desktop client. */
export function recordReadings(records:ScaleRecord[]):{readings:ScaleReading[];latest?:ScaleRecord;delta?:number}{
 const latest=records[0];
 if(!latest||!Number.isFinite(latest.weight)||latest.weight<=0)return {readings:[]};
 const list:ScaleReading[]=[{label:'体重',text:latest.weight.toFixed(1),unit:'kg'}];
 const add=(label:string,value:number|null|undefined,unit:string)=>{
   if(typeof value!=='number'||!Number.isFinite(value)||value<=0)return;
   if(list.some(reading=>reading.label===label))return;
   list.push({label,text:Number.isInteger(value)?String(value):value.toFixed(1),unit});
 };
 add('BMI',latest.bmi,'');
 add('体脂率',latest.bodyFat,'%');
 add('肌肉量',latest.muscle,'kg');
 add('水分',latest.water,'%');
 add('内脏脂肪',latest.visceralFat,'');
 add('身体得分',latest.score,'');
 const previous=records[1];
 const delta=previous&&Number.isFinite(previous.weight)?Math.round((latest.weight-previous.weight)*10)/10:undefined;
 return {readings:list.slice(0,6),latest,delta};
}

function measuredAt(time:number):string{
 if(!Number.isFinite(time)||time<=0)return '';
 const date=new Date(time*1000);
 const pad=(value:number)=>String(value).padStart(2,'0');
 return `${date.getMonth()+1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// Re-renders rebuild the page, so one fetch per minute serves all of them.
const historyCache=new Map<string,{at:number;promise:Promise<ScaleRecord[]>}>();
function cachedHistory(did:string,load:()=>Promise<ScaleRecord[]>):Promise<ScaleRecord[]>{
 const hit=historyCache.get(did);
 if(hit&&Date.now()-hit.at<60_000)return hit.promise;
 const promise=load().catch(error=>{historyCache.delete(did);throw error;});
 historyCache.set(did,{at:Date.now(),promise});
 return promise;
}

/** Body composition is published per model, so the page shows the readings the
 * device actually declares instead of assuming one fixed set of metrics. */
export function scalePage(p:{device:Device;panel?:DevicePanel;back:()=>void;history?:()=>Promise<ScaleRecord[]>}):HTMLElement{
 const readings=scaleReadings(p.panel);
 const stage=element('div','device-stage'),page=element('section','device-page page-scale');
 stage.append(page);page.dataset.presentationTemplate='scale';page.dataset.scaleView='home';
 const back=button('','page-icon-button',p.back,'back');back.setAttribute('aria-label','返回家庭');
 page.append(element('header','device-page-header',back,element('div','device-page-title',element('h2','',p.device.name))));
 const body=element('div','device-page-scroll scale-content');
 const hero=element('section','scale-hero');
 const label=element('p','scale-label','体重');
 const digits=element('p','scale-value');
 const caption=element('p','scale-caption');
 caption.hidden=true;
 const grid=element('div','scale-metrics');
 hero.append(label,digits,caption);
 body.append(hero,grid);
 page.append(body);
 const paint=(items:ScaleReading[],hint?:string)=>{
  const main=items[0];
  digits.replaceChildren();
  label.textContent=main?.label??'体重';
  if(main){
   digits.classList.remove('reading-unavailable');
   digits.append(main.text,element('span','scale-unit',main.unit));
  }else{
   digits.classList.add('reading-unavailable');
   digits.append(missingReadingText);
  }
  caption.textContent=hint??'';
  caption.hidden=!hint;
  grid.replaceChildren();
  for(const reading of items.slice(1))grid.append(element('div','scale-metric',
    element('p','scale-metric-value',reading.text,reading.unit?element('span','scale-metric-unit',reading.unit):''),
    element('p','scale-metric-label',reading.label)));
  grid.hidden=items.length<2;
 };
 const local=p.device.online?readings:[];
 paint(local);
 if(p.history){
  void cachedHistory(p.device.did,p.history).then(records=>{
   if(!page.isConnected)return;
   const fromRecords=recordReadings(records);
   if(!fromRecords.readings.length)return;
   const when=measuredAt(fromRecords.latest?.time??0);
   const delta=fromRecords.delta;
   const change=delta===undefined||delta===0?'':` · 较上次 ${delta>0?'+':''}${delta.toFixed(1)} kg`;
   paint(fromRecords.readings,`${when}${change}`);
  }).catch(()=>{/* The device reading, if any, stays on screen. */});
 }
 return stage;
}
