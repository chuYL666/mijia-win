import {deviceSurfaces} from './device-surfaces';
import type {RouterPageProps as Props} from './router-page-props';
import {routerPublicSpeed,routerSpeed} from '../router';
import {button,element} from './dom';
import {officialIcon} from '../icons';
import {deviceWait} from './device-loading';
import {missingReadingText} from '../logic';

function networkIllustration():SVGSVGElement {
 const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 400 400');svg.setAttribute('aria-hidden','true');
 // Independent geometric illustration; vendor package artwork is not bundled.
 svg.innerHTML='<g fill="#dce5f0" opacity=".48"><path d="m65 125 80-46 80 46-80 46zM145 200l80-46 80 46-80 46zM65 275l80-46 80 46-80 46zM225 125l60-35 60 35-60 35z"/><path d="m65 125 80 46v28l-80-46zm80 75 80 46v28l-80-46zm-80 75 80 46v28l-80-46zm160-150 60 35v28l-60-35z" fill="#d0dcec"/><path d="m145 171 80-46v28l-80 46zm80 75 80-46v28l-80 46zm-80 75 80-46v28l-80 46zm140-161 60-35v28l-60 35z" fill="#e8eef7"/></g><g fill="#6da5ff"><ellipse cx="285" cy="126" rx="47" ry="27" opacity=".04"/><ellipse cx="285" cy="126" rx="34" ry="20" opacity=".09"/><ellipse cx="285" cy="126" rx="21" ry="12" opacity=".15"/><ellipse cx="285" cy="126" rx="12" ry="7" opacity=".28"/></g>';
 return svg;
}
function uptimeText(seconds:number):string {
 const days=Math.floor(seconds/86400),hours=Math.floor(seconds%86400/3600),minutes=Math.floor(seconds%3600/60);
 if(days>0)return hours>0?`${days} 天 ${hours} 小时`:`${days} 天`;
 if(hours>0)return minutes>0?`${hours} 小时 ${minutes} 分`:`${hours} 小时`;
 return minutes>0?`${minutes} 分钟`:'不到 1 分钟';
}
function percentText(ratio:number,digits=0):string {
 return `${(ratio*100).toFixed(digits)}%`;
}
function meterCard(label:string,value:string,detail?:string|null,ratio?:number|null):HTMLElement {
 const card=element('div','router-metric',element('span','router-metric-label',label),element('strong','router-metric-value',value));
 if(ratio!==undefined&&ratio!==null){
  const fill=element('span','router-meter-fill');
  fill.style.width=`${Math.max(0,Math.min(1,ratio))*100}%`;
  card.append(element('span','router-meter',fill));
 }
 if(detail)card.append(element('span','router-metric-detail',detail));
 return card;
}
export function routerPage(p:Props):HTMLElement {
 const s=p.state,r=s.report,stage=element('div','device-stage'),page=element('section','device-page page-router page-router-home'),body=element('div','device-page-scroll router-content');
 stage.append(page);page.dataset.presentationTemplate='router';page.dataset.routerView='home';page.dataset.routerLoading=String(s.loading);page.setAttribute('aria-busy',String(s.loading));
 const back=button('','page-icon-button',p.back,'back');back.setAttribute('aria-label','返回家庭');
 page.append(element('header','device-page-header',back,element('div','device-page-title',element('h2','',p.device.name))),body);
 if(p.device.online&&!r&&s.loading&&!p.panel){body.append(deviceWait(p.artwork,p.device.name,false));return deviceSurfaces(stage);}
 const report=p.device.online&&!s.error&&r?.did===p.device.did&&r.model===p.device.model?r:undefined;
 const panel=p.device.online&&p.panel?.did===p.device.did&&p.panel.model===p.device.model?p.panel:undefined;
 const normal=report?.network==='ok'&&report?.connected!==false;
 const hero=element('section','router-hero router-hero-compact',
  element('h1',`router-network${normal?' normal':''}`,!p.device.online?'路由器已离线':normal?'网络连接正常':'路由器在线'));
 const speeds=element('div','router-speeds');
 for(const [kind,value] of [['up',report?.uploadBps],['down',report?.downloadBps]] as const){
   const speed=routerSpeed(value??routerPublicSpeed(panel,kind)),digits=element('strong','router-speed-value');
   const available=speed.value!=='--';
   if(!available){digits.textContent=missingReadingText;digits.classList.add('reading-unavailable');}
   else{
     const padded=speed.value.padStart(3,'0');
     [...padded].forEach((digit,index)=>digits.append(element('span',index<padded.length-speed.value.length?'placeholder':'',digit)));
   }
   const row=element('div','router-speed',digits,element('div','router-speed-unit',officialIcon('router:arrow-'+kind,'router-speed-arrow'),element('span','',speed.unit)));
   const label=kind==='up'?'上传速度':'下载速度';
   row.setAttribute('aria-label',available?`${label} ${speed.value}${speed.unit}`:label);
   speeds.append(row);
 }
 hero.append(speeds);
 const badges=element('div','router-badges');
 for(const [on,text] of [[report?.wifi7,'Wi-Fi 7'],[report?.support160m,'160 MHz'],[report?.meshSupport,'Mesh']] as const) if(on===true)badges.append(element('span','router-badge',text));
 if(report?.redmi===true)badges.append(element('span','router-badge router-badge-redmi','Redmi'));
 if(badges.childElementCount)hero.append(badges);
 if(report?.displayName&&report.displayName!==p.device.name)hero.append(element('p','router-subtitle',report.displayName));
 hero.append(networkIllustration());
 body.append(hero);

 if(report){
  const cards:HTMLElement[]=[];
  if(typeof report.clientCount==='number')cards.push(meterCard('在线设备',`${report.clientCount} 台`));
  if(typeof report.uptimeSec==='number')cards.push(meterCard('运行时长',uptimeText(report.uptimeSec)));
  if(typeof report.memoryUsage==='number')cards.push(meterCard('内存占用',percentText(report.memoryUsage),report.memoryTotal?`共 ${report.memoryTotal}`:null,report.memoryUsage));
  if(typeof report.cpuLoad==='number'){
   const detail=[report.cpuCore?`${report.cpuCore} 核`:null,report.cpuHz].filter(Boolean).join(' · ');
   cards.push(meterCard('CPU 负载',percentText(report.cpuLoad,1),detail||null,report.cpuLoad));
  }
  if(typeof report.temperature==='number')cards.push(meterCard('机身温度',`${report.temperature}°C`));
  if(report.romVersion)cards.push(meterCard('固件版本',report.romVersion));
  if(cards.length){
   const grid=element('div','router-metrics');
   grid.append(...cards);
   body.append(element('section','router-panel',element('h3','router-panel-title','运行状态'),grid));
  }
  const facts:string[]=[];
  if(report.hardware)facts.push(`型号 ${report.hardware}`);
  if(report.connected===true)facts.push('已连接互联网');
  else if(report.connected===false)facts.push('未连接互联网');
  if(report.countryCode)facts.push(report.countryCode);
  if(facts.length)body.append(element('p','router-facts',facts.join(' · ')));
  const nodes=report.nodes.filter(node=>node.name||node.hardware||node.romVersion);
  if(nodes.length){
   const list=element('ul','router-nodes');
   for(const node of nodes){
    const meta=[node.hardware,node.romVersion].filter(Boolean).join(' · ');
    const item=element('li','router-node',element('span',`router-node-dot${node.online===false?' offline':''}`),
      element('div','router-node-text',element('strong','router-node-name',node.name??node.hardware??'网络节点'),meta?element('span','router-node-meta',meta):null));
    if(node.mesh===true)item.append(element('span','router-node-tag','Mesh'));
    list.append(item);
   }
   body.append(element('section','router-panel',element('h3','router-panel-title','网络节点'),list));
  }
  if(s.error)body.append(element('p','router-facts router-facts-warn',s.error.message));
  else if(report.warnings.length)body.append(element('p','router-facts',`部分信息暂不可用：${report.warnings.join(' ')}`));
 }
 return deviceSurfaces(stage);
}
