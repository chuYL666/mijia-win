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
  label:filterLabel(service,index,candidates.length),
  life,
  left:numericProperty(service,'filter-left-time'),
  used:numericProperty(service,'filter-used-time'),
 }));
}
function filterLabel(service:Service,index:number,total:number):string{
 const description=service.description??'',name=service.name??'';
 if(/ppc|复合/i.test(description))return '复合滤芯';
 if(/(?:^|\W)ro(?:\W|$)|反渗透|osmosis/i.test(description))return '反渗透滤芯';
 if(/ppc|复合/i.test(name))return '复合滤芯';
 if(/ro|osmosis/i.test(name)&&name!=='filter')return '反渗透滤芯';
 return total>1?`滤芯 ${index+1}`:'滤芯';
}
function filterValue(property:Property|undefined):number|undefined{
 const value=property?.value;
 return typeof value==='number'&&Number.isFinite(value)?value:undefined;
}
function filterCaption(filter:PurifierFilter):string|undefined{
 const left=filterValue(filter.left);
 if(left!==undefined&&left>0)return `剩余约 ${days(filter.left!,left)}`;
 const used=filterValue(filter.used);
 if(used!==undefined&&used>0)return `已使用 ${days(filter.used!,used)}`;
 return undefined;
}
function days(property:Property,value:number):string{
 const hours=(property.unit??'days')==='hours'||property.unit==='hour';
 return hours?`${Math.max(1,Math.round(value/24))} 天`:`${Math.round(value)} 天`;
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

/** Remaining life is the reading users open this page for, so each cartridge gets
 * its own bar plus the days left when the firmware publishes them. */
function filterSection(filters:PurifierFilter[],online:boolean):HTMLElement{
 const section=element('section','purifier-filters');
 section.append(element('h3','purifier-filters-title','滤芯剩余'));
 for(const filter of filters){
  const raw=online?filterValue(filter.life):undefined;
  const percent=raw===undefined?undefined:Math.max(0,Math.min(100,Math.round(raw)));
  const row=element('div','purifier-filter');
  row.dataset.siid=String(filter.life.siid);row.dataset.piid=String(filter.life.piid);row.dataset.filterName=filter.label;
  const value=element('span',percent===undefined?'purifier-filter-value reading-unavailable':'purifier-filter-value',percent===undefined?missingReadingText:`${percent}%`);
  const caption=online?filterCaption(filter):undefined;
  const head=element('div','purifier-filter-head',element('span','purifier-filter-name',filter.label));
  if(caption)head.append(element('span','purifier-filter-caption',caption));
  head.append(value);
  const bar=element('div','purifier-filter-bar');
  bar.setAttribute('role','progressbar');bar.setAttribute('aria-label',`${filter.label}剩余`);bar.setAttribute('aria-valuemin','0');bar.setAttribute('aria-valuemax','100');
  if(percent!==undefined)bar.setAttribute('aria-valuenow',String(percent));
  const fill=element('i','purifier-filter-fill');
  fill.style.width=`${percent??0}%`;
  if(percent!==undefined)fill.dataset.level=percent<=10?'low':percent<=30?'warn':'ok';
  bar.append(fill);row.append(head,bar);
  section.append(row);
 }
 return section;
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

/** Desktop purifier is a status-only page. */
export function purifierPage(p:{device:Device;panel?:DevicePanel;back:()=>void;softener?:boolean}):HTMLElement{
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
 const usageCard=usageSection(usage,p.device.online);
 if(usageCard)body.append(usageCard);
 if(filters.length)body.append(filterSection(filters,p.device.online));
 return stage;
}
