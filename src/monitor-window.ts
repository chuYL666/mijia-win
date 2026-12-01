import './style.css';
import './theme.css';
import './ui/quiet-feedback.css';
import {isTauri} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import {getCurrentWindow} from '@tauri-apps/api/window';
import {api} from './api';
import {normalizeError} from './logic';
import {setupDesktopFrame} from './ui/desktop-frame';
import {nativeFullscreen,setNativeFullscreen} from './desktop-fullscreen';
import {MonitorWall} from './ui/monitor-wall';
import {hasOpenDropdown,dropdownMenu} from './ui/dropdown';
import {dismissOutsideMenu} from './ui/dialog-dismiss';
import {element} from './ui/dom';
import type {MonitorCatalog} from './monitor-catalog';

setupDesktopFrame();
// The wall keeps the shared frame but names its own window in the titlebar.
const frameTitle=document.querySelector<HTMLElement>('.desktop-title-drag>span');
if(frameTitle)frameTitle.textContent='米家监控';
window.addEventListener('monitor-exit',()=>exit());

const REFRESH_MS=60000;
const host=document.getElementById('app')!;
const notice=document.createElement('p');
notice.className='monitor-window-notice';
notice.setAttribute('role','status');
notice.hidden=true;
notice.style.cssText='position:fixed;inset:auto 0 0 0;z-index:20;margin:0;padding:10px 14px;background:#1b1d1f;color:#d6dadd;font-size:13px;line-height:18px;text-align:center';
host.append(notice);

const wall=new MonitorWall(exit,error=>report(normalizeError(error).message));
host.append(wall.root);
let flight:Promise<void>|undefined;

/** The wall follows the main window's household; switching here changes both. */
const homeButton=element('button','desktop-monitor-action monitor-home-button','切换家庭');
homeButton.type='button';
homeButton.setAttribute('aria-haspopup','menu');
homeButton.setAttribute('aria-expanded','false');
const titleActions=document.querySelector('.desktop-monitor-actions');
(titleActions??wall.root).append(homeButton);
let homeMenu:HTMLElement|undefined;
let homeDismiss:()=>void=()=>{};
let homes:MonitorCatalog['homes']=[];
let currentHome='';
function closeHomeMenu():void{
 homeDismiss();homeDismiss=()=>{};homeMenu?.remove();homeMenu=undefined;
 homeButton.setAttribute('aria-expanded','false');homeButton.textContent=currentHome?`家庭 · ${homeName(currentHome)}`:'切换家庭';
}
function homeName(id:string):string{return homes.find(h=>h.home.id===id)?.home.name??'默认家庭';}
function openHomeMenu():void{
 if(homeMenu){closeHomeMenu();return;}
 if(hasOpenDropdown())return;
 const items=homes.filter(h=>!h.error).map(h=>({value:h.home.id,label:`${h.home.name}${h.home.shared?' · 共享':''}${h.home.id===currentHome?'（当前）':''}`,selected:h.home.id===currentHome}));
 if(!items.length){report('当前账号没有可切换的家庭。');return;}
 homeMenu=dropdownMenu({label:'切换监控家庭',id:'monitor-home-menu',className:'monitor-home-menu',selection:true,items,
  choose:value=>{const id=value;closeHomeMenu();if(id===currentHome)return;void switchHome(id);}});
 document.body.append(homeMenu);
 homeButton.setAttribute('aria-expanded','true');
 homeDismiss=dismissOutsideMenu(homeButton,homeMenu,closeHomeMenu);
}
homeButton.addEventListener('click',event=>{event.stopPropagation();openHomeMenu();});
async function switchHome(homeId:string):Promise<void>{
 try{
  const catalog=await api.selectHome(homeId);
  if(!catalog||!catalog.devices)throw Error('家庭切换未完成。');
  await load();
 }catch(error){report(normalizeError(error).message);}
}

function exit():void{if(isTauri())void getCurrentWindow().close();}
function report(message:string):void{notice.textContent=message;notice.hidden=false;notice.style.background='#3d2627';}

/** The wall follows the household the main window shows unless every home is selected. */
function scoped(catalog:MonitorCatalog,homeId:string|null):MonitorCatalog{
 if(catalog.allHomes||!homeId)return catalog;
 const homes=catalog.homes.filter(entry=>entry.home.id===homeId);
 return homes.length?{...catalog,homes}:catalog;
}

function load():Promise<void>{
 if(flight)return flight;
 if(document.hidden)return Promise.resolve();
 flight=(async()=>{
  try{
   const session=await api.session();
   if(!session.loggedIn){wall.close();report('请先在米家窗口登录小米账号。');return;}
   const catalog=await api.monitorCatalog();
   const homeId=await api.monitorWindowHome();
   homes=catalog.homes;currentHome=homeId??'';
   homeButton.textContent=currentHome?`家庭 · ${homeName(currentHome)}`:'切换家庭';
   notice.hidden=true;
   wall.updateAll(scoped(catalog,homeId));
  }catch(error){report(normalizeError(error).message);}
 })().finally(()=>{flight=undefined;});
 return flight;
}

async function toggleFullscreen():Promise<void>{
 try{if(nativeFullscreen()||document.fullscreenElement)await setNativeFullscreen(false);else await setNativeFullscreen(true);}
 catch(error){report(normalizeError(error).message);}
}

window.addEventListener('keydown',event=>{
 if(event.key==='F11'||event.key==='Enter'&&event.altKey){event.preventDefault();void toggleFullscreen();}
});
// A minimized wall releases its camera sessions instead of timing out on a
// reader that stopped polling, and reconnects when it is shown again.
document.addEventListener('visibilitychange',()=>{if(document.hidden)wall.close();else void load();});
window.addEventListener('pagehide',()=>wall.close());
void listen('monitor-window-refresh',()=>{void load();}).catch(()=>{});
setInterval(()=>void load(),REFRESH_MS);
void load();
