import './style.css';
import './theme.css';
import './ui/quiet-feedback.css';
import {isTauri} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import {getCurrentWindow} from '@tauri-apps/api/window';
import {api} from './api';
import {normalizeError} from './logic';
import {nativeFullscreen,setNativeFullscreen} from './desktop-fullscreen';
import {MonitorWall} from './ui/monitor-wall';
import type {MonitorCatalog} from './monitor-catalog';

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
   notice.hidden=true;
   wall.updateAll(scoped(catalog,await api.monitorWindowHome()));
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
