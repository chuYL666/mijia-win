import './toothbrush-page.css';
import type {Device,DevicePanel,Property} from '../types';
import {button,element} from './dom';
import {propertyReading} from '../panel-layout';
import {deviceUnit} from '../device-labels';
import {missingReadingText,reportedTime} from '../logic';

/** 小米/素士牙刷在米家里只暴露两组数据：电量（可带充电状态）与设备信息。
 * 页面按手机 App 的样子做成一个电量环 + 一行同步说明，数据缺失时如实写
 * 「暂无数据」，不使用任何推测值。 */
export function toothbrushPage({device,panel,back,artwork}:{
  device:Device;panel?:DevicePanel;back:()=>void;artwork:()=>HTMLElement;
}):HTMLElement{
  const services=panel?.services.filter(s=>s.siid>0)??[];
  const find=(serviceNames:string[],propertyNames:string[]):Property|undefined=>{
    for(const name of propertyNames){
      const matches=services.filter(s=>serviceNames.includes(s.name)).flatMap(s=>s.properties.filter(p=>p.name===name&&p.siid===s.siid));
      if(matches.length===1)return matches[0];
    }
  };
  const battery=find(['battery','battery-service','ble-battery'],['battery-level']);
  const charging=find(['battery','battery-service','ble-battery'],['charging-state']);
  const firmware=find(['device-information'],['firmware-revision']);
  const reading=propertyReading(battery);
  const level=typeof reading.value==='number'?Math.max(0,Math.min(100,Math.round(reading.value))):undefined;

  const backButton=button('','page-icon-button',back,'back');
  backButton.setAttribute('aria-label','返回家庭');
  const title=element('div','device-page-title',element('h2','',device.name),
    element('p','',device.online?'在线':'设备离线 · 电量取最近一次云端记录'));
  const page=element('section','device-page page-toothbrush');
  page.dataset.presentationTemplate='toothbrush';
  page.dataset.visualAdapter='toothbrush';

  const hero=element('section','tb-hero');
  const ring=element('div','tb-ring');
  ring.style.setProperty('--tb-level',String(level??0));
  if(level===undefined)ring.dataset.empty='true';
  ring.setAttribute('role','img');
  ring.setAttribute('aria-label',level===undefined?'电量暂未上报':`电量 ${level}%`);
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('class','tb-ring-svg');
  svg.setAttribute('viewBox','0 0 120 120');
  svg.append(svgCircle('tb-ring-track',0),svgCircle('tb-ring-value',level??0));
  ring.append(svg,
  element('div','tb-ring-text',
    element('strong','',level===undefined?missingReadingText:String(level)),
    level===undefined?null:element('span','','%'),
    element('em','','电量')));
  hero.append(ring);

  const source=reading.source==='live'?'实时读取':reading.source==='recent'?'最近一次读取':
    reading.source==='reported'?`云端记录 · ${reportedTime(battery!)}`:'尚未同步过数据';
  hero.append(element('p','tb-source',source));
  if(charging){
    const state=propertyReading(charging).value;
    const text=typeof state==='boolean'?(state?'正在充电':'未在充电'):
      typeof state==='string'&&state.trim()?state:undefined;
    if(text)hero.append(element('p','tb-charging',text));
  }
  page.append(element('header','device-page-header',backButton,title),element('div','device-page-scroll',
    element('div','category-product',artwork()),hero));

  const rows:HTMLElement[]=[];
  if(battery){
    const value=reading.value;
    rows.push(infoRow('当前电量',value==null?missingReadingText:`${value}${deviceUnit(battery.unit)||'%'}`));
  }
  if(firmware&&typeof firmware.value==='string'&&firmware.value.trim())rows.push(infoRow('固件版本',firmware.value.trim()));
  if(panel?.model)rows.push(infoRow('型号',panel.model));
  if(rows.length)page.querySelector('.device-page-scroll')!.append(element('section','native-card tb-info',...rows));
  return element('div','device-stage',page);
}

function infoRow(label:string,value:string):HTMLElement{
  return element('div','tb-info-row',element('span','',label),element('strong','',value));
}

/** 100 分制圆环：0 值时刻度长度为 0，空值走 CSS 的虚线占位。 */
function svgCircle(className:string,percent:number):SVGCircleElement{
  const circle=document.createElementNS('http://www.w3.org/2000/svg','circle');
  circle.setAttribute('class',className);
  circle.setAttribute('cx','60');circle.setAttribute('cy','60');circle.setAttribute('r','52');
  if(className==='tb-ring-value'){
    const length=2*Math.PI*52;
    circle.setAttribute('stroke-dasharray',`${(length*percent/100).toFixed(2)} ${length.toFixed(2)}`);
  }
  return circle;
}
