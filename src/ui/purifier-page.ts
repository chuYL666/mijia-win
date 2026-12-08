import type {Device,DevicePanel,Property,Service} from '../types';
import {detailProperty,detailServices} from '../appliance-details';
import {numericValue} from '../panel-layout';
import {waterHardness} from '../kitchen-controls';
import {deviceUnit} from '../device-labels';
import {element,button} from './dom';
import {deviceUnavailablePage} from './device-unavailable';
import {missingReadingText} from '../logic';

interface PurifierReadings { tds?:Property; raw?:Property; temperature?:Property; }
export interface PurifierFilter { label:string; life:Property; left?:Property; used?:Property; }

/** Numeric properties that came back from the panel are usable even when the
 * firmware omits the read access flag, which several purifiers do for cartridges. */
function numericProperty(service:Service,name:string):Property|undefined{
 const property=detailProperty(service,name)??(()=>{
  const matches=service.properties.filter(item=>item.name===name);
  return matches.length===1&&/^(u?int(8|16|32|64)|float|double)$/.test(matches[0].format)?matches[0]:undefined;
 })();
 return property;
}
/** Filter cartridges live in one `filter` service each; the count differs by model. */
export function purifierFilters(panel:DevicePanel|undefined):PurifierFilter[]{
 const candidates=detailServices(panel)
  .map(service=>({service,life:numericProperty(service,'filter-life-level')}))
  .filter((item):item is {service:Service;life:Property}=>item.life!==undefined);
 return candidates.map(({service,life},index)=>({
  label:filterName(service,index,candidates.length),
  life,
  left:numericProperty(service,'filter-left-time'),
  used:numericProperty(service,'filter-used-time'),
 }));
}
/** 手机端直接显示滤芯本体名（复合滤芯 PPC、RO400G 反渗透滤芯…）。
 * 这里优先用固件给出的描述，只有描述是通用词时才退回序号。 */
function filterName(service:Service,index:number,total:number):string{
 const raw=`${service.description??''} ${service.name??''}`.replace(/\s+/g,' ').trim();
 const description=(service.description??'').replace(/\s+/g,' ').trim();
 const generic=/^(?:filter(?: service)?|滤芯|过滤|unknown)$/i;
 const composite=/ppc|复合|composite/i.test(raw);
 const osmosis=/反渗透|osmosis|\bro\b|\bro\d/i.test(raw);
 const capacity=raw.match(/(\d{3,4})\s*g\b/i)?.[1]??raw.match(/\bro\s*(\d{3,4})\b/i)?.[1];
 if(composite)return '复合滤芯 PPC';
 if(osmosis)return capacity?`RO${capacity}G 反渗透滤芯`:'反渗透滤芯';
 const named=description&&!generic.test(description)?description:undefined;
 if(named)return named;
 return total>1?`滤芯 ${index+1}`:'滤芯';
}
function filterValue(property:Property|undefined):number|undefined{
 const value=property?.value;
 return typeof value==='number'&&Number.isFinite(value)?value:undefined;
}
function purifierReadings(panel:DevicePanel|undefined):PurifierReadings{
 const services=detailServices(panel);
 const unique=(name:string)=>{
   const matches=services.filter(service=>service.name===name);
   return matches.length===1?matches[0]:undefined;
 };
 type Reading=ReturnType<typeof detailProperty>;
 const numeric=(property:Reading)=>property&&/^(u?int(8|16|32|64)|float|double)$/.test(property.format)?property:undefined;
 // Vendors publish the same reading under different service and property
 // names across firmware generations, so look for the reading itself before
 // declaring the page unsupported.
 const find=(names:string[],accept?:(property:NonNullable<Reading>)=>boolean)=>{
   const preferred=[unique('water-purifier'),unique('tds-sensor'),...services];
   for(const service of preferred)for(const name of names)if(service){
     const property=numeric(detailProperty(service,name));
     if(property&&(!accept||accept(property)))return property;
   }
 };
 const tdsUnit=(property:NonNullable<Reading>)=>!property.unit||['ppm','none','mg/l','mg/L'].includes(property.unit);
 return {
   tds:find(['tds-out','tds','water-tds','purified-tds','tds-value'],tdsUnit),
   raw:find(['tds-in','in-tds','raw-tds','tap-tds','source-tds'],tdsUnit),
   temperature:find(['temperature','water-temperature'],property=>property.unit==='celsius'),
 };
}

/** Usage readings come from the schema's own `water-use-details` service: this
 * firmware reports the last production run (volume in mL and run time in
 * seconds), not a daily total, so the card never claims a period. Total purified
 * water is the RO cartridge's accumulated flow, which only it can carry. */
export interface PurifierUsage { output?:Property; duration?:Property; total?:Property; }
export function purifierUsage(panel:DevicePanel|undefined):PurifierUsage{
 const services=detailServices(panel);
 const details=services.filter(item=>item.name==='water-use-details');
 const only=details.length===1?details[0]:undefined;
 // The last filter service is the RO cartridge; its used flow is the water the
 // membrane actually delivered.
 const total=services
  .filter(item=>item.name==='filter')
  .sort((a,b)=>b.siid-a.siid)
  .map(item=>numericProperty(item,'filter-used-flow'))
  .find(item=>item!==undefined);
 return {
  output:only?numericProperty(only,'pure-water-output'):undefined,
  duration:only?numericProperty(only,'water-production-time'):undefined,
  total,
 };
}
function usageValue(prop:Property|undefined,online:boolean):number|undefined{
 const value=online?numericValue(prop):undefined;
 return value!==undefined&&Number.isFinite(value)&&value>=0?value:undefined;
}
const litres=(ml:number):{text:string;unit:string}=>
 ml>=1000?{text:(Math.round(ml/10)/100).toFixed(2).replace(/\.?0+$/,''),unit:'L'}:{text:String(Math.round(ml)),unit:'ml'};
function duration(seconds:number):{text:string;unit:string}{
 if(seconds<60)return{text:String(Math.round(seconds)),unit:'秒'};
 if(seconds<3600)return{text:String(Math.round(seconds/60)),unit:'分钟'};
 return{text:(Math.round(seconds/360)/10).toFixed(1),unit:'小时'};
}

function readingText(device:Device,property:Property|undefined):string{
 const value=device.online?numericValue(property):undefined;
 return value!=null&&Number.isFinite(value)?String(value):missingReadingText;
}

/** Remaining life is the reading users open this page for: the cartridge name
 * leads the row and the percentage sits under it, exactly like the phone app.
 * The old numbered badge is gone, so nothing duplicates the name. */
function filterSection(filters:PurifierFilter[],online:boolean):HTMLElement{
 const list=element('ul','purifier-filter-card native-card');
 list.setAttribute('aria-label','滤芯剩余');
 filters.forEach(filter=>{
  const raw=online?filterValue(filter.life):undefined;
  const percent=raw===undefined?undefined:Math.max(0,Math.min(100,Math.round(raw)));
  const copy=element('div','',
   element('strong','',filter.label),
   element('span',percent===undefined?'reading-unavailable':'',percent===undefined?missingReadingText:`剩余 ${percent}%`));
  const row=element('li','purifier-filter-row',copy);
  row.dataset.siid=String(filter.life.siid);row.dataset.piid=String(filter.life.piid);row.dataset.filterName=filter.label;
  if(percent!==undefined)row.dataset.filterLevel=percent<=10?'low':percent<=30?'warn':'ok';
  list.append(row);
 });
 return element('div','purifier-filter-footer',list);
}

/** Water usage card: purified volume and run time of the last production run
 * plus the total the RO membrane has delivered so far. */
function usageSection(usage:PurifierUsage,online:boolean):HTMLElement|undefined{
 if(!usage.output&&!usage.duration&&!usage.total)return undefined;
 const output=usageValue(usage.output,online);
 const seconds=usageValue(usage.duration,online);
 const total=usageValue(usage.total,online);
 const section=element('section','purifier-usage');
 section.append(element('h3','purifier-usage-title','用水详情'));
 const grid=element('div','purifier-usage-grid');
 const stat=(label:string,reading:{text:string;unit?:string}|undefined):HTMLElement=>{
  const line=element('p',reading?'purifier-usage-value':'purifier-usage-value reading-unavailable');
  if(reading){
   line.append(element('span','purifier-usage-number',reading.text));
   if(reading.unit)line.append(element('span','purifier-usage-unit',reading.unit));
  }else line.append(missingReadingText);
  return element('div','purifier-usage-stat',line,element('p','purifier-usage-label',label));
 };
 grid.append(
  stat('本次出水量',output===undefined?undefined:litres(output)),
  stat('制水时长',seconds===undefined?undefined:duration(seconds)),
  stat('累计净水量',total===undefined?undefined:{text:String(Math.round(total)),unit:'L'}),
 );
 section.append(grid);
 return section;
}

/** 用水统计：今日 / 当月用量来自云端累计读数的差值，异步填进来。 */
function waterStat(label:string):{node:HTMLElement;set:(value:number|undefined)=>void}{
 const line=element('p','purifier-usage-value');
 const node=element('div','purifier-usage-stat',line,element('p','purifier-usage-label',label));
 const set=(value:number|undefined)=>{
  line.replaceChildren();
  if(value===undefined||!Number.isFinite(value)){
   line.classList.add('reading-unavailable');
   line.append(missingReadingText);
   return;
  }
  line.classList.remove('reading-unavailable');
  const reading=litres(value*1000);
  line.append(element('span','purifier-usage-number',reading.text));
  if(reading.unit)line.append(element('span','purifier-usage-unit',reading.unit));
 };
 set(undefined);
 return {node,set};
}

function waterHistorySection(load:()=>Promise<{today?:number|null;month?:number|null}|null>):HTMLElement{
 const section=element('section','purifier-usage');
 section.append(element('h3','purifier-usage-title','用水统计'));
 const today=waterStat('今日用水'),month=waterStat('本月用水');
 section.append(element('div','purifier-usage-grid',today.node,month.node));
 const note=element('p','purifier-usage-note','');
 note.hidden=true;
 section.append(note);
 void load()
  .then(report=>{
   const hasToday=typeof report?.today==='number',hasMonth=typeof report?.month==='number';
   today.set(hasToday?report!.today! : undefined);
   month.set(hasMonth?report!.month! : undefined);
   // 两个都没有就别只留两行「--」，说清楚是云端没记录。
   if(!hasToday&&!hasMonth){
    note.textContent='云端暂时没有这台设备的按天用水记录。';
    note.hidden=false;
   }
  })
  .catch(()=>{
   today.set(undefined);
   month.set(undefined);
   note.textContent='用水统计读取失败，稍后再打开本页试试。';
   note.hidden=false;
  });
 return section;
}

/** Desktop purifier is a status-only page. */
export function purifierPage(p:{device:Device;panel?:DevicePanel;back:()=>void;softener?:boolean;waterUsage?:()=>Promise<{today?:number|null;month?:number|null}|null>}):HTMLElement{
 const readings=p.softener?{}:purifierReadings(p.panel);
 const {tds,raw,temperature}=readings;
 const filters=p.softener?[]:purifierFilters(p.panel);
 const usage=p.softener?{}:purifierUsage(p.panel);
 const hardness=p.softener?waterHardness(p.device,p.panel):undefined;
 const report=!p.softener&&p.device.model==='xiaomi.waterpuri.lx32'&&!p.panel?.unsupportedReason?p.panel?.purifier:undefined;
 if(!p.softener&&!tds&&!raw&&!temperature&&!filters.length&&!report)return deviceUnavailablePage(p.device,p.back);
 const stage=element('div','device-stage'),page=element('section','device-page page-purifier purifier-status-only');
 stage.append(page);page.dataset.purifierView='home';page.dataset.presentationTemplate=p.softener?'water-softener':'purifier';
 const back=button('','page-icon-button',p.back,'back');back.setAttribute('aria-label','返回家庭');page.append(element('header','device-page-header',back,element('div','device-page-title',element('h2','',p.device.name))));
 const body=element('div','device-page-scroll');page.append(body);
  const hero=element('section','purifier-hero');
  if(p.softener||tds||report?.tds!=null){
   const property=p.softener?hardness:tds;
   const value=p.device.online?(report?report.tds:numericValue(property)):undefined;
   const digits=element('p','purifier-tds');
   if(property){digits.dataset.control='Status';digits.dataset.siid=String(property.siid);digits.dataset.piid=String(property.piid);digits.dataset.propertyName=property.name;}
   if(value!=null&&Number.isFinite(value)&&value>=0){
    const padding=Math.max(0,3-String(Math.trunc(value)).length);
    digits.append(element('span','purifier-tds-zero','0'.repeat(padding)),String(value));
   }else{digits.classList.add('reading-unavailable');digits.append(missingReadingText);}
   const unit=deviceUnit(hardness?.unit);
   hero.append(element('p','purifier-tds-label',p.softener?`当前水硬度${unit?` (${unit})`:''}`:'直饮水 TDS'),digits);
  }
  const stats:{text:string;label:string}[]=[];
  if(raw)stats.push({text:readingText(p.device,raw),label:'自来水 TDS'});
  if(temperature||report?.temperature!=null){
   const value=p.device.online?(report?report.temperature:numericValue(temperature)):undefined;
   const valid=value!=null&&Number.isFinite(value);
   stats.push({text:valid?String(value):missingReadingText,label:'自来水水温 (℃)'});
  }
  if(stats.length){
   const row=element('div','purifier-stats');
   for(const stat of stats)row.append(element('div','purifier-stat',
     element('p',stat.text===missingReadingText?'purifier-stat-value reading-unavailable':'purifier-stat-value',stat.text),
     element('p','purifier-stat-label',stat.label)));
   hero.append(row);
  }
  const wave=element('div','purifier-wave');wave.setAttribute('aria-hidden','true');
  for(const [index,color]of ['#cbd9e5','#b4cbdf','#a4bfd5'].entries()){
   const layer=element('div',`purifier-wave-layer wave-${index}`);layer.style.setProperty('--water-color',`var(--water-layer-${index},${color})`);layer.innerHTML='<svg viewBox="0 0 1500 120" preserveAspectRatio="none"><path d="M0 56Q187.5 26 375 56T750 56Q937.5 26 1125 56T1500 56V120H0Z" fill="var(--water-color)"/></svg>';wave.append(layer);
  }
  hero.append(wave);body.append(hero);
 if(filters.length)body.append(filterSection(filters,p.device.online));
 // 今日 / 当月用水比「本次出水量」更常看，放在用水详情上面。
 if(!p.softener&&p.waterUsage)body.append(waterHistorySection(p.waterUsage));
 const usageCard=usageSection(usage,p.device.online);
 if(usageCard)body.append(usageCard);
 return stage;
}
