/** Per-camera diagnostics. Opens from a tile's top-right "test" button so a
 * black frame can be explained without hunting through the app-wide log. */
import {api} from '../api';
import {normalizeError} from '../logic';
import {button,element} from './dom';
import {dismissOnBackdrop} from './dialog-dismiss';
import './camera-diagnostics.css';

export interface DiagnosticsView {
 title:string;
 lines:readonly string[];
 error?:string;
}

export function diagnosticsText(view:DiagnosticsView):string{
 return [view.title,view.error??'',...view.lines].filter(Boolean).join('\n');
}

export function showCameraDiagnostics(owner:HTMLElement,did:string,name:string):void{
 let dialog=owner.ownerDocument.querySelector<HTMLDialogElement>('dialog.camera-diagnostics');
 let fresh=false;
 if(!dialog){
  dialog=owner.ownerDocument.createElement('dialog');
  dialog.className='camera-diagnostics';
  dialog.setAttribute('aria-label','摄像头诊断日志');
  fresh=true;
 }
 const panel=dialog;
 const title=element('h2','camera-diagnostics-title',`${name} · 连接日志`);
 const meta=element('p','camera-diagnostics-meta',`设备 ${did} · 最近 200 行`);
 const body=element('pre','camera-diagnostics-body','正在读取日志…');
 const hint=element('p','camera-diagnostics-hint','日志只保存在本机，用于排查连接、认证与解码问题。');
 const copy=button('复制日志','camera-diagnostics-action',()=>{void copyText();});
 const close=button('关闭','camera-diagnostics-action',()=>panel.close());
 const actions=element('div','camera-diagnostics-actions',copy,close);
 const view:DiagnosticsView={title:title.textContent??'',lines:[]};
 const copied=()=>{copy.textContent='已复制，可直接粘贴发送';hint.textContent='日志已复制到剪贴板，直接粘贴发给开发者即可用于适配。';};
 const copyText=async()=>{
  try{await navigator.clipboard.writeText(diagnosticsText(view));copied();}
  catch{copy.textContent='复制失败，请手动选择日志';setTimeout(()=>copy.textContent='复制日志',2000);}
 };
 if(fresh){
  panel.append(title,meta,body,hint,actions);
  owner.ownerDocument.body.append(panel);
  dismissOnBackdrop(panel,()=>panel.close());
  panel.addEventListener('close',()=>panel.remove());
 }
 panel.replaceChildren(title,meta,body,hint,actions);
 title.textContent=`${name} · 连接日志`;
 meta.textContent=`设备 ${did} · 最近 200 行`;
 view.lines=[];view.error=undefined;
 if(!panel.open)panel.showModal();
 void api.cameraDiagnosticLog(did,200).then(lines=>{
  if(!panel.isConnected)return;
  view.lines=lines;
  body.textContent=lines.length?lines.join('\n'):'暂无此摄像头的日志。请重现一次黑屏或连接失败后再点测试。';
  if(lines.length)void copyText();
 }).catch(error=>{
  if(!panel.isConnected)return;
  view.error=normalizeError(error).message;
  body.textContent=`读取失败：${view.error}`;
 });
}
