import {isTauri} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import {api} from '../api';
import type {AppUpdateStatus} from '../application-settings';
import {updateTransferText} from '../update-feedback';
import {button,element} from './dom';
import './app-update-result.css';

const PROMPT_KEY='mijia.update-prompted.v1';
let open=false;

function prompted(version:string):boolean{
 try{return localStorage.getItem(PROMPT_KEY)===version;}catch{return false;}
}
function remember(version:string):void{
 try{localStorage.setItem(PROMPT_KEY,version);}catch{/* 记不住时本次仍提示一次 */}
}

/** 新版本弹窗：有签名包就直接更新，没有就打开本仓库的下载页。 */
export async function showUpdateAvailable(status:AppUpdateStatus,options:{manual?:boolean}={}):Promise<void>{
 if(!isTauri()||open)return;
 // 刚更新完的「已更新到 X」弹窗还在时不要叠一层，否则两个遮罩互相挡住。
 if(document.querySelector('.app-update-backdrop'))return;
 const version=status.latestVersion;
 if(status.state!=='available'&&status.state!=='ready')return;
 if(!version||version===status.currentVersion)return;
 if(!options.manual&&prompted(version))return;
 open=true;
 remember(version);
 const root=document.getElementById('app'),wasInert=root?.inert??false,previous=document.activeElement;
 if(root)root.inert=true;
 const overlay=element('div','app-update-backdrop'),dialog=element('section','app-update-dialog');
 dialog.setAttribute('role','dialog');dialog.setAttribute('aria-modal','true');dialog.setAttribute('aria-labelledby','app-update-available-title');dialog.tabIndex=-1;
 const title=element('h2','',`发现新版本 v${version}`);title.id='app-update-available-title';
 dialog.append(element('header','app-update-result-heading',title,element('p','',`当前版本 v${status.currentVersion}`)));
 const content=element('div','app-update-result-content');
 const lines=(status.notes??'').split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
 for(const line of lines.slice(0,8)){
  if(/^#{1,3}\s/.test(line))continue;
  const text=line.replace(/^[-*]\s+/,'').replace(/\*\*(.*?)\*\*/g,'$1');
  const match=/^(新增|修复|改进|优化)[：:\s]?(.*)$/.exec(text);
  if(match)content.append(element('div','app-update-change',element('span','app-update-change-kind',match[1]),element('p','',match[2])));
  else content.append(element('p','app-update-change-text',text));
 }
 if(!content.childElementCount)content.append(element('p','app-update-change-text','本次更新包含体验与稳定性改进。'));
 dialog.append(content);

 const error=element('p','app-update-result-error');error.hidden=true;error.setAttribute('role','alert');
 // Live “来源 / 速度 / 已下载” line: the download can be tens of megabytes, so a
 // frozen button with no feedback reads as a hang.
 const transfer=element('p','app-update-transfer');transfer.hidden=true;transfer.setAttribute('aria-live','polite');
 const unlisteners:(()=>void)[]=[];
 const close=()=>{for(const stop of unlisteners)try{stop();}catch{/* 已释放 */}unlisteners.length=0;overlay.remove();open=false;if(root)root.inert=wasInert;if(previous instanceof HTMLElement&&previous.isConnected)previous.focus({preventScroll:true});};
 const later=button('稍后','app-update-result-button',close);
 let primary:HTMLButtonElement;
 const install=()=>{
   if(primary.disabled)return;
   primary.disabled=true;primary.textContent=status.canInstall?'正在安装…':'正在下载更新…';
   transfer.hidden=false;transfer.textContent=status.canInstall?'准备安装，安装完成会自动重启…':'正在连接更新源…';
   void listen<AppUpdateStatus>('desktop-update-state',event=>{
    const next=event.payload;
    if(next.state==='downloading'){
     const progress=updateTransferText(next);
     transfer.textContent=next.message.includes('切换')?`${next.message}${progress?` ${progress}`:''}`:progress||'正在下载更新…';
    }else if(next.state==='ready'||next.state==='installing'){
     transfer.textContent='下载完成，正在安装并重启…';
    }else if(next.state==='error'){
     transfer.hidden=true;primary.disabled=false;primary.textContent=status.canInstall?'重启并安装':'立即更新';
     error.textContent=next.message||'更新未能完成，请稍后在设置中重试。';error.hidden=false;
    }
   }).then(stop=>{if(overlay.isConnected)unlisteners.push(stop);else stop();}).catch(()=>{});
   void api.startAppUpdate().catch((reason:unknown)=>{
    primary.disabled=false;primary.textContent=status.canInstall?'重启并安装':'立即更新';transfer.hidden=true;
    error.textContent=typeof reason==='object'&&reason!==null&&'message'in reason?String((reason as {message:unknown}).message):'更新未能开始，请稍后在设置中重试。';
    error.hidden=false;
   });
 };
 if(status.canInstall){
  primary=button('重启并安装','app-update-result-button app-update-result-primary',install);
 }else if(status.canDownload){
  primary=button('立即更新','app-update-result-button app-update-result-primary',install);
 }else{
  primary=button('前往下载','app-update-result-button app-update-result-primary',()=>{
   if(!status.downloadUrl)return;
   primary.disabled=true;
   void api.openAppDownload(status.downloadUrl).then(close).catch(()=>{
    primary.disabled=false;
    error.textContent='无法打开下载页面，请稍后重试。';error.hidden=false;
   });
  });
 }
 dialog.append(element('footer','app-update-result-footer',error,transfer,element('div','app-update-result-actions',later,primary)));
 dialog.addEventListener('keydown',event=>{
  event.stopPropagation();
  if(event.key==='Escape'){event.preventDefault();event.stopPropagation();close();}
  if(event.key==='Tab'){
   const controls=[...dialog.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')],first=controls[0],last=controls.at(-1);
   if(event.shiftKey&&(document.activeElement===first||document.activeElement===dialog)){event.preventDefault();last?.focus();}
   else if(!event.shiftKey&&(document.activeElement===last||document.activeElement===dialog)){event.preventDefault();first?.focus();}
  }
 });
 overlay.addEventListener('click',event=>{if(event.target===overlay)close();});
 overlay.append(dialog);document.body.append(overlay);queueMicrotask(()=>dialog.focus({preventScroll:true}));
}
