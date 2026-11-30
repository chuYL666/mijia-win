import type {AppError,Device} from './types';
import type {CameraEvent,CameraFeatures,CameraReply,SavedCameraMedia,CameraOperation} from './camera-types';
import {CAMERA_READ_BATCH} from './camera-types';
import {normalizeError} from './logic';
import {cloudDoorbellProfile} from './camera-profiles';
export interface MonitorContext {homeId:string;generation:number;allHomes?:boolean;memberHomes?:Record<string,string>;homeNames?:Record<string,string>}
export interface MonitorTimings {cloudStartMs?:number|null;cloudReadyMs?:number|null;connectStartMs?:number|null;connectedMs?:number|null;authenticatedMs?:number|null;firstPacketMs?:number|null;route?:string|null}
export interface MonitorRow {did:string;revision:number;state:string;events:CameraEvent[];error?:AppError|null;timings?:MonitorTimings|null;qualities?:CameraFeatures['qualities'];features?:CameraFeatures;diagnostics?:{queuedBytes:number;peakBytes:number;recoveries:number}}
export type MonitorOperation={kind:'quality';quality:string}|{kind:'listen'|'talk';enabled:boolean}|{kind:'record';enabled:boolean;width?:number;height?:number;lensId?:number;atTimestamp?:number;mediaGeneration?:number};
export interface MonitorDetail {leaseId:string;features:CameraFeatures}
export interface MonitorTransport {
 detailOpen?:(c:MonitorContext,id:string,did:string,revision:number)=>Promise<MonitorDetail>;
 detailCommand?:(c:MonitorContext,id:string,did:string,revision:number,leaseId:string,operation:CameraOperation)=>Promise<CameraReply>;
 microphone?:(c:MonitorContext,id:string,did:string,revision:number,leaseId:string|null,packet:string)=>Promise<void>;
 detailClose?:(c:MonitorContext,id:string,did:string,revision:number,leaseId:string)=>Promise<void>;
 create:(c:MonitorContext,dids:string[])=>Promise<string>;
 read:(c:MonitorContext,id:string)=>Promise<MonitorRow[]>;
 retry:(c:MonitorContext,id:string,did:string)=>Promise<void>;
 stop:(c:MonitorContext,id:string)=>Promise<void>;
 command?:(c:MonitorContext,id:string,did:string,revision:number,operation:MonitorOperation)=>Promise<CameraReply>;
 screenshot?:(c:MonitorContext,id:string,did:string,revision:number,png:string)=>Promise<SavedCameraMedia|null>;
}
export function monitorEligible(device:Device):boolean {
 const category=device.specType?.split(':')[3];
 return !cloudDoorbellProfile(device.model)&&!['video-doorbell','doorbell'].includes(category??'')&&!device.model.includes('.cateye.')&&(category==='camera'||device.model.includes('.camera.'));
}
export function monitorRetryDelay(error:AppError|undefined,state:string,attempt:number):number|undefined {
 if(state==='closed')return 30000;
 if(state!=='error'||error&&(!error.retryable||['unsupported','videoUnsupported','videoProtocolUnsupported','videoAuthRejected','forbidden','permission','permissionDenied','readOnly','authExpired'].includes(error.kind)))return undefined;
 return [5000,15000,30000,60000][Math.min(Math.max(0,attempt),3)];
}

/** Group ownership survives rendering. Every asynchronous result is scoped to
 * one epoch; a late create is explicitly stopped without touching a newer group. */
export class MonitorConnection {
 private epoch=0;private context?:MonitorContext;private id?:string;private timer?:ReturnType<typeof setTimeout>;
 private starting?:Promise<string>;private retries=new Map<string,ReturnType<typeof setTimeout>>();private attempts=new Map<string,number>();private retrying=new Set<string>();private revisions=new Map<string,number>();
 private stopped:Promise<unknown>=Promise.resolve();private decoderFailures=new Set<string>();private readFailures=0;
 private pollTimer?:ReturnType<typeof setTimeout>;private pollingPaused=false;private pollVersion=0;private readingEpoch?:number;private dids:string[]=[];private sessions=0;private lastPollAt=0;
 private waitingSince=new Map<string,{state:string;since:number}>();
 /** Bumped whenever the underlying group is recreated, so tiles resync their revision. */
 get generation():number{return this.sessions;}
 constructor(private transport:MonitorTransport,private rows:(rows:MonitorRow[])=>void,private error:(error:unknown)=>void,
  private isAcceleratedReplay?:(row:MonitorRow)=>boolean){}
 open(context:MonitorContext,dids:string[],attempt=0):void {
  this.close();const epoch=this.epoch;this.context={...context};this.dids=[...dids];++this.sessions;
  void this.stopped.then(async()=>{
   if(epoch!==this.epoch)return;
   try {
    const opening=this.transport.create(context,dids);this.starting=opening;const id=await opening;
    if(this.starting===opening)this.starting=undefined;
    if(epoch!==this.epoch){return;}
    this.id=id;this.pollNow();
   }catch(error){if(epoch===this.epoch){this.starting=undefined;this.error(error);const delay=monitorRetryDelay(normalizeError(error),'error',attempt);if(delay!==undefined)this.timer=setTimeout(()=>{if(epoch===this.epoch)this.open(context,dids,attempt+1);},delay);}}
  });
 }
 setPollingPaused(paused:boolean):void {
  if(paused===this.pollingPaused)return;
  this.pollingPaused=paused;++this.pollVersion;
  clearTimeout(this.pollTimer);this.pollTimer=undefined;
  if(!paused)this.pollNow();
 }
 private pollNow():void {
  if(!this.pollingPaused&&this.context&&this.id&&this.readingEpoch!==this.epoch)void this.poll(this.context,this.id,this.epoch);
 }
 private schedulePoll(delay:number):void {
  if(!this.pollingPaused)this.pollTimer=setTimeout(()=>{this.pollTimer=undefined;this.pollNow();},delay);
 }
 private async poll(context:MonitorContext,id:string,epoch:number):Promise<void>{
  const version=this.pollVersion;this.readingEpoch=epoch;this.lastPollAt=Date.now();
  const current=()=>epoch===this.epoch&&version===this.pollVersion&&!this.pollingPaused;
  try {
   const rows=await this.transport.read(context,id);if(!current())return;this.readFailures=0;
   const fresh=rows.filter(row=>{const previous=this.revisions.get(row.did)??-1;if(row.revision<previous)return false;if(row.revision>previous)this.decoderFailures.delete(row.did);this.revisions.set(row.did,row.revision);return true;});
   this.rows(fresh);if(!current())return;
   for(const row of fresh){
    if(row.state==='live'&&!this.decoderFailures.has(row.did)){this.attempts.delete(row.did);this.cancelRetry(row.did);this.waitingSince.delete(row.did);}
    else if(row.state==='offline'||['connecting','waiting-frame'].includes(row.state)&&!this.decoderFailures.has(row.did)){
     // A stream can authenticate and then never deliver a frame; that used to park here forever.
     if(this.decoderFailures.has(row.did)){this.waitingSince.delete(row.did);this.cancelRetry(row.did);continue;}
     const phase=this.waitingSince.get(row.did);
     // Each phase owns its own budget. Punching through a bad link legitimately needs
     // ~50 s (relay list 10 s, punch 20+15 s, auth 15 s) and a first frame another 35 s.
     // A single 45 s deadline killed healthy reconnects mid-handshake, and because the
     // clock never restarted when `connecting` became `waiting-frame`, a stream that had
     // only just authenticated was torn down again a few seconds later.
     const since=phase?.state===row.state?phase.since:Date.now();
     this.waitingSince.set(row.did,{state:row.state,since});
     if(Date.now()-since>(row.state==='connecting'?80000:50000)){this.waitingSince.delete(row.did);this.retryStream(row.did);continue;}
     this.cancelRetry(row.did);
    }
    else {const delay=monitorRetryDelay(row.error??undefined,row.state,this.attempts.get(row.did)??0);if(delay!==undefined&&!this.retries.has(row.did)&&!this.retrying.has(row.did))this.retries.set(row.did,setTimeout(()=>{this.retries.delete(row.did);this.retry(row.did);},delay));}
   }
   if(current()){
    const backlog=fresh.some(row=>row.events.length>=CAMERA_READ_BATCH&&this.isAcceleratedReplay?.(row));
    // Five or more tiles decode at once; a 100 ms read made the renderer the bottleneck
    // and every stalled poll was then blamed on the cameras.
    this.schedulePoll(backlog?16:this.dids.length>=5?180:100);
   }
  }catch(error){if(current()){this.error(error);const delay=monitorRetryDelay(normalizeError(error),'error',this.readFailures++);if(delay!==undefined)this.schedulePoll(delay);else this.reopen(context,epoch);}}
  finally{if(this.readingEpoch===epoch)this.readingEpoch=undefined;if(epoch===this.epoch&&version!==this.pollVersion)this.pollNow();}
 }
 /** A dead poll (stale group, closed session) used to stop the loop for good, which froze every tile until the wall was reopened. */
 private reopen(context:MonitorContext,epoch:number):void{
  if(epoch!==this.epoch||this.pollingPaused||!this.dids.length)return;
  clearTimeout(this.pollTimer);
  this.pollTimer=setTimeout(()=>{this.pollTimer=undefined;if(epoch===this.epoch&&this.dids.length)this.open({...context},[...this.dids],1);},1500);
 }
 /** The poll loop is the only reader of the backend session. If it stops — an
  * exception path that never rescheduled, a promise that never settled — every
  * tile freezes on its last state and the wall looks like it must be reopened.
  * The hygiene tick calls this so a silent stall repairs itself. */
 ensurePolling():boolean{
  if(this.pollingPaused||!this.context||!this.id)return false;
  if(Date.now()-(this.lastPollAt||0)<8000)return false;
  this.lastPollAt=Date.now();this.readingEpoch=undefined;++this.pollVersion;
  this.pollNow();
  return true;
 }
 /** Forces a fresh stream for one camera without touching its neighbours. */
 retryStream(did:string):void{  this.decoderFailures.delete(did);this.cancelRetry(did);this.retrying.delete(did);
  // A retry is a different attempt: keep the phase clock from expiring the new one instantly.
  this.waitingSince.delete(did);
  if(!this.retries.has(did))this.retry(did);
 }
 /** Last resort for a tile that stayed black through repeated single-camera retries:
  * rebuild the whole media group, the same repair as closing and reopening the wall. */
 rebuildGroup():void{
  const context=this.context;
  if(!context||!this.dids.length||this.pollingPaused)return;
  for(const did of this.dids)this.cancelRetry(did);
  this.reopen({...context},this.epoch);
 }
 retry(did:string):void {
  if(!this.context||!this.id||this.retrying.has(did))return;
  this.cancelRetry(did);const context=this.context,id=this.id,epoch=this.epoch;this.retrying.add(did);this.attempts.set(did,(this.attempts.get(did)??0)+1);
  void this.transport.retry(context,id,did).catch(error=>{if(epoch===this.epoch){this.error(error);const delay=monitorRetryDelay(normalizeError(error),'error',this.attempts.get(did)??0);if(delay!==undefined&&!this.retries.has(did))this.retries.set(did,setTimeout(()=>{this.retries.delete(did);this.retry(did);},delay));}}).finally(()=>{if(epoch===this.epoch)this.retrying.delete(did);});
 }
 decoderFailed(did:string):void {
  if(!this.context||!this.id||this.decoderFailures.has(did))return;
  this.decoderFailures.add(did);this.cancelRetry(did);
  this.retries.set(did,setTimeout(()=>{this.retries.delete(did);this.retry(did);},monitorRetryDelay(undefined,'error',this.attempts.get(did)??0)!));
 }
 private cancelRetry(did:string):void{const timer=this.retries.get(did);if(timer!==undefined)clearTimeout(timer);this.retries.delete(did);}
 private async action<T>(did:string,revision:number,run:(c:MonitorContext,id:string)=>Promise<T>):Promise<T>{
  const c=this.context,id=this.id,epoch=this.epoch;
  const current=()=>epoch===this.epoch&&this.revisions.get(did)===revision;
  if(!c||!id||!current())throw {kind:'staleContext',message:'视频会话已改变。',retryable:false};
  const result=await run({...c,homeId:c.memberHomes?.[did]??c.homeId},id);
  if(!current())throw {kind:'staleContext',message:'视频会话已改变。',retryable:false};
  return result;
 }
 command(did:string,revision:number,operation:MonitorOperation):Promise<CameraReply>{return this.action(did,revision,(c,id)=>{if(!this.transport.command)throw {kind:'unsupported',message:'当前连接不支持此操作。',retryable:false};return this.transport.command(c,id,did,revision,operation);});}
 screenshot(did:string,revision:number,png:string):Promise<SavedCameraMedia|null>{return this.action(did,revision,(c,id)=>{if(!this.transport.screenshot)throw {kind:'unsupported',message:'当前连接不支持截图。',retryable:false};return this.transport.screenshot(c,id,did,revision,png);});}
 detailOpen(did:string,revision:number):Promise<MonitorDetail>{return this.action(did,revision,(c,id)=>{if(!this.transport.detailOpen)throw Error('当前连接不支持设备详情。');return this.transport.detailOpen(c,id,did,revision);});}
 detailCommand(did:string,revision:number,leaseId:string,operation:CameraOperation):Promise<CameraReply>{return this.action(did,revision,(c,id)=>{if(!this.transport.detailCommand)throw Error('详情连接已关闭。');return this.transport.detailCommand(c,id,did,revision,leaseId,operation);});}
 microphone(did:string,revision:number,leaseId:string|null,packet:string):Promise<void>{return this.action(did,revision,(c,id)=>{if(!this.transport.microphone)throw Error('对讲连接已关闭。');return this.transport.microphone(c,id,did,revision,leaseId,packet);});}
 detailClose(did:string,revision:number,leaseId:string):Promise<void>{return this.action(did,revision,(c,id)=>this.transport.detailClose?.(c,id,did,revision,leaseId)??Promise.resolve());}
 close():void {
  ++this.epoch;if(this.timer!==undefined)clearTimeout(this.timer);this.timer=undefined;
  clearTimeout(this.pollTimer);this.pollTimer=undefined;
  for(const did of this.retries.keys())this.cancelRetry(did);
  this.attempts.clear();this.retrying.clear();this.revisions.clear();this.decoderFailures.clear();this.readFailures=0;
  const c=this.context,id=this.id,opening=this.starting;this.context=undefined;this.id=undefined;this.starting=undefined;
  const closing=c?(id?this.transport.stop(c,id):opening?.then(id=>this.transport.stop(c,id))):undefined;
  if(closing)this.stopped=Promise.resolve(closing).catch(()=>{});
 }
}
