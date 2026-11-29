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
 return `${date.getFullYear()}/${pad(date.getMonth()+1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function shortDay(time:number):string{
 if(!Number.isFinite(time)||time<=0)return '';
 const date=new Date(time*1000);
 const pad=(value:number)=>String(value).padStart(2,'0');
 return `${pad(date.getMonth()+1)}/${pad(date.getDate())}`;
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

const svgNs='http://www.w3.org/2000/svg';
function shape(tag:string,attributes:Record<string,string>):SVGElement{
 const node=document.createElementNS(svgNs,tag) as SVGElement;
 for(const [name,value] of Object.entries(attributes))node.setAttribute(name,value);
 return node;
}

/** Weight trend, drawn from the account's own weighings: the phone app leads
 * with the same curve, so the last reading sits on a dot at the line's end. */
function weightTrend(records:ScaleRecord[]):HTMLElement|undefined{
 const series=records.filter(record=>Number.isFinite(record.weight)&&record.weight>0).slice(0,14).reverse();
 if(series.length<2)return;
 const values=series.map(record=>record.weight);
 const min=Math.min(...values),max=Math.max(...values);
 const spread=max-min||Math.max(1,Math.abs(max)*0.01);
 const low=min-spread*.2,high=max+spread*.2;
 const width=320,height=132,padX=3,padY=14;
 const xAt=(index:number)=>padX+(width-padX*2)*(index/(series.length-1));
 const yAt=(value:number)=>padY+(height-padY*2)*(1-(value-low)/(high-low));
 const last=series[series.length-1]!;
 const line=series.map((record,index)=>`${index?'L':'M'}${xAt(index).toFixed(1)} ${yAt(record.weight).toFixed(1)}`).join(' ');
 const area=`${line} L${xAt(series.length-1).toFixed(1)} ${height} L${xAt(0).toFixed(1)} ${height} Z`;
 const graph=shape('svg',{viewBox:`0 0 ${width} ${height}`,preserveAspectRatio:'none','aria-hidden':'true'});
 graph.append(shape('path',{class:'scale-trend-area',d:area}),shape('path',{class:'scale-trend-line',d:line}));
 const dot=element('span','scale-trend-dot');
 dot.style.left=`${(xAt(series.length-1)/width)*100}%`;
 dot.style.top=`${(yAt(last.weight)/height)*100}%`;
 const scale=element('div','scale-trend-scale',element('span','',max.toFixed(1)),element('span','',min.toFixed(1)));
 const figure=element('figure','scale-trend',
  element('div','scale-trend-plot',graph,dot,scale),
  element('div','scale-trend-axis',element('span','',shortDay(series[0]!.time)),element('span','',shortDay(last.time))));
 figure.setAttribute('aria-label',`体重趋势：最近 ${series.length} 次，最高 ${max.toFixed(1)} kg，最低 ${min.toFixed(1)} kg`);
 return figure;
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

 const whole=element('span','scale-weight-whole');
 const fraction=element('span','scale-weight-fraction');
 const unit=element('span','scale-unit','kg');
 const weight=element('p','scale-weight',whole,fraction,unit);
 const when=element('p','scale-when');
 const note=element('p','scale-note');
 const hero=element('section','scale-hero',weight,when,note);

 const metrics=element('div','scale-metrics');
 const report=element('div','scale-report');
 report.hidden=true;
 const reportToggle=button('查看报告','scale-card-action',()=>{
  report.hidden=!report.hidden;
  reportToggle.setAttribute('aria-expanded',String(!report.hidden));
  reportToggle.textContent=report.hidden?'查看报告':'收起报告';
 });
 reportToggle.setAttribute('aria-expanded','false');
 const card=element('section','scale-card',metrics,reportToggle,report);

 const historyList=element('div','scale-history-list');
 historyList.hidden=true;
 const historyToggle=button('历史记录','scale-history-toggle',()=>{
  historyList.hidden=!historyList.hidden;
  historyToggle.setAttribute('aria-expanded',String(!historyList.hidden));
 });
 historyToggle.setAttribute('aria-expanded','false');
 const historyCard=element('section','scale-card scale-history-card',historyToggle,historyList);
 historyCard.hidden=true;
 const trendSlot=element('div','scale-trend-slot');

 body.append(hero,trendSlot,card,historyCard);
 page.append(body);

 const unavailable=()=>{
  weight.classList.add('reading-unavailable');
  whole.textContent=missingReadingText;fraction.textContent='';unit.hidden=true;
 };
 const paintWeight=(value:number|undefined,time?:number,difference?:number)=>{
  if(value===undefined||!Number.isFinite(value)||value<=0)unavailable();
  else{
   weight.classList.remove('reading-unavailable');
   const [text,fractionText]=value.toFixed(1).split('.');
   whole.textContent=text??'0';fraction.textContent=`.${fractionText??'0'}`;unit.hidden=false;
  }
  const stamp=time?measuredAt(time):'';
  when.textContent=stamp;when.hidden=!stamp;
  note.textContent=difference===undefined?'':`较上次 ${difference>0?'+':''}${difference.toFixed(1)} kg`;
  note.hidden=!note.textContent;
 };
 const paintMetrics=(items:ScaleReading[],expanded:ScaleReading[])=>{
  metrics.replaceChildren();
  for(const reading of items.slice(0,3))metrics.append(element('div','scale-metric',
   element('p','scale-metric-value',reading.text,reading.unit?element('span','scale-metric-unit',reading.unit):''),
   element('p','scale-metric-label',reading.label)));
  report.replaceChildren();
  for(const reading of expanded)report.append(element('div','scale-report-row',
   element('span','scale-report-label',reading.label),
   element('span','scale-report-value',`${reading.text}${reading.unit}`)));
  reportToggle.hidden=!expanded.length;
  if(!expanded.length){report.hidden=true;reportToggle.setAttribute('aria-expanded','false');reportToggle.textContent='查看报告';}
 };
 const paintHistory=(records:ScaleRecord[])=>{
  historyList.replaceChildren();
  const rows=records.filter(record=>Number.isFinite(record.weight)&&record.weight>0).slice(0,10);
  if(rows.length<2){historyCard.hidden=true;return;}
  for(const [index,record] of rows.entries()){
   const older=rows[index+1];
   const change=older&&Number.isFinite(older.weight)?Math.round((record.weight-older.weight)*10)/10:undefined;
   historyList.append(element('div','scale-history-row',
    element('span','scale-history-when',measuredAt(record.time)),
    element('span','scale-history-weight',`${record.weight.toFixed(1)} kg`),
    element('span','scale-history-delta',change===undefined||change===0?'':`${change>0?'+':''}${change.toFixed(1)}`)));
  }
  historyCard.hidden=false;
 };

 const local=p.device.online?readings:[];
 const main=local[0];
 paintWeight(main?Number.parseFloat(main.text.replace(/[^\d.]/g,'')):undefined);
 paintMetrics(local.slice(1),local.slice(4));
 if(p.history){
  void cachedHistory(p.device.did,p.history).then(records=>{
   if(!page.isConnected)return;
   const fromRecords=recordReadings(records);
   if(!fromRecords.readings.length)return;
   const latest=fromRecords.latest;
   paintWeight(latest?.weight,latest?.time,fromRecords.delta);
   paintMetrics(fromRecords.readings.slice(1),fromRecords.readings.slice(4));
   const trend=weightTrend(records);
   if(trend)trendSlot.replaceChildren(trend);
   paintHistory(records);
  }).catch(()=>{/* The device reading, if any, stays on screen. */});
 }
 return stage;
}
