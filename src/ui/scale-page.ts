import type {Device,DevicePanel,Property,ScaleRecord} from '../types';
import {detailServices} from '../appliance-details';
import {numericValue} from '../panel-layout';
import {element,button} from './dom';
import {missingReadingText} from '../logic';
import {
 familyLabel,payloadMeasurements,scaleCapabilities,scaleMembers,
 type ScaleCapability,type ScaleMeasurement,type ScaleMember,
} from './scale-model';
import {claimKey,loadClaims,saveClaim} from './scale-claims';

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

const payloadProperties=new Set(['weight-data','body-composition','report-offline-data']);

export function scaleReadings(panel:DevicePanel|undefined):ScaleReading[]{
 const found=new Map<string,ScaleReading>();
 const payload=new Map<string,ScaleReading>();
 for(const service of detailServices(panel)){
  if(service.name==='user-management'||service.name==='device-information')continue;
  for(const property of service.properties){
   if(property.unsupportedReason)continue;
   const name=property.name;
   if(name.includes('battery')||name.startsWith('user-'))continue;
   if(payloadProperties.has(name)){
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

/** 设备负载里的原始称重，用来生成待认领记录。 */
export function panelMeasurements(panel:DevicePanel|undefined):ScaleMeasurement[]{
 const into=new Map<string,ScaleMeasurement>();
 for(const service of detailServices(panel)){
  for(const property of service.properties){
   if(typeof property.value!=='string'||!payloadProperties.has(property.name))continue;
   payloadMeasurements(property.value,into);
  }
 }
 return [...into.values()].sort((a,b)=>b.time-a.time);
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

const capabilityNotes:{key:keyof Pick<ScaleCapability,'weight'|'bodyComposition'|'history'|'claim'>;label:string;off:string}[]=[
 {key:'weight',label:'体重',off:'该型号没有公开体重读数'},
 {key:'bodyComposition',label:'身体成分',off:'该型号只上报体重，不含体脂率等成分'},
 {key:'history',label:'历史记录',off:'该型号不上传称重记录，只能读取账号已有记录'},
 {key:'claim',label:'成员认领',off:'该型号不支持多成员待认领记录'},
];

export function scalePage(p:{device:Device;panel?:DevicePanel;back:()=>void;history?:()=>Promise<ScaleRecord[]>}):HTMLElement{
 const capability=scaleCapabilities(p.panel);
 const readings=capability.weight?scaleReadings(p.panel):[];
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
 hero.hidden=!capability.weight;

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
 card.hidden=!capability.bodyComposition;

 const claimsCard=element('section','scale-card scale-claim-card');
 claimsCard.hidden=!capability.claim;
 const claimList=element('div','scale-claim-list');
 claimsCard.append(
  element('header','scale-claim-heading',
   element('h3','','待认领记录'),
   element('p','','称重后为这条记录选择成员，下次就能对上号。')),
  claimList,
  element('p','scale-claim-note','认领只记录在本机，不会写回设备或账号。'));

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

 const meta=element('div','scale-meta',
  element('p','scale-model-line',`型号 ${p.device.model} · ${familyLabel(capability.family)}`),
  element('div','scale-capabilities'));
 for(const item of capabilityNotes){
  const on=capability[item.key];
  const chip=element('span','scale-capability',item.label);
  chip.dataset.state=on?'on':'off';
  chip.title=on?'此型号支持':item.off;
  meta.lastElementChild!.append(chip);
 }

 const empty=element('section','scale-card scale-empty-card',
  element('h3','','该型号没有公开读数'),
  element('p','','米家公开的型号描述里没有体重属性。用手机米家同步一次后，历史记录仍会显示在这里。'));
 empty.hidden=capability.weight||capability.bodyComposition;

 body.append(meta,hero,trendSlot,card,claimsCard,empty,historyCard);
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

 // 待认领记录来自设备自己上报的负载；设备登记过成员的记录不再要求认领。
 const measurements=capability.claim?panelMeasurements(p.panel):[];
 const members:ScaleMember[]=capability.claim?scaleMembers(p.panel):[];
 let claims=capability.claim?loadClaims(p.device.did):{};
 const memberLabel=(id:string)=>id==='self'?'我自己':members.find(member=>member.id===id)?.label??id;
 const paintClaims=():void=>{
  claimList.replaceChildren();
  const pending:ScaleMeasurement[]=[];
  const claimed:{measurement:ScaleMeasurement;label:string;registered:boolean}[]=[];
  for(const measurement of measurements){
   const registered=measurement.userId?members.find(member=>member.id===measurement.userId):undefined;
   const claim=claims[claimKey(measurement)];
   if(registered)claimed.push({measurement,label:registered.label,registered:true});
   else if(claim)claimed.push({measurement,label:memberLabel(claim.member),registered:false});
   else pending.push(measurement);
  }
  for(const measurement of pending.slice(0,6)){
   const select=element('select','scale-claim-select') as HTMLSelectElement;
   select.setAttribute('aria-label','选择成员');
   const blank=element('option','','选择成员') as HTMLOptionElement;
   blank.value='';select.append(blank);
   const self=element('option','','我自己') as HTMLOptionElement;
   self.value='self';select.append(self);
   for(const member of members){
    const option=element('option','',member.label) as HTMLOptionElement;
    option.value=member.id;select.append(option);
   }
   select.addEventListener('change',()=>{
    if(!select.value)return;
    claims=saveClaim(p.device.did,claimKey(measurement),select.value);
    paintClaims();
   });
   claimList.append(element('div','scale-claim-row',
    element('div','scale-claim-copy',
     element('p','scale-claim-weight',`${measurement.weight.toFixed(1)} kg`),
     element('p','scale-claim-when',measurement.time?measuredAt(measurement.time):'时间未上报')),
    select));
  }
  for(const item of claimed.slice(0,4)){
   const undo=button('撤销','scale-claim-undo',()=>{
    claims=saveClaim(p.device.did,claimKey(item.measurement),null);
    paintClaims();
   });
   undo.disabled=item.registered;
   if(item.registered)undo.hidden=true;
   claimList.append(element('div','scale-claim-row scale-claim-row-claimed',
    element('div','scale-claim-copy',
     element('p','scale-claim-weight',`${item.measurement.weight.toFixed(1)} kg`),
     element('p','scale-claim-when',`${item.measurement.time?measuredAt(item.measurement.time):'时间未上报'} · ${item.label}`)),
    undo));
  }
  if(!claimList.childElementCount)
   claimList.append(element('p','scale-claim-empty','暂无待认领记录。下次称重后，未能匹配成员的记录会出现在这里。'));
 };
 if(capability.claim)paintClaims();

 const local=capability.weight?readings:[];
 const main=local[0];
 if(capability.weight)paintWeight(main?Number.parseFloat(main.text.replace(/[^\d.]/g,'')):undefined);
 if(capability.bodyComposition)paintMetrics(local.slice(1),local.slice(4));
 if(p.history){
  void cachedHistory(p.device.did,p.history).then(records=>{
   if(!page.isConnected)return;
   const fromRecords=recordReadings(records);
   if(!fromRecords.readings.length)return;
   const latest=fromRecords.latest;
   if(capability.weight)paintWeight(latest?.weight,latest?.time,fromRecords.delta);
   if(capability.bodyComposition)paintMetrics(fromRecords.readings.slice(1),fromRecords.readings.slice(4));
   const trend=weightTrend(records);
   if(trend&&capability.history)trendSlot.replaceChildren(trend);
   paintHistory(records);
  }).catch(()=>{/* The device reading, if any, stays on screen. */});
 }
 return stage;
}
