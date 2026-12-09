import {monitorGridView,monitorPager,monitorSplitMenu,sizeMonitorGrid} from './camera-control-view';
import {api} from '../api';
import {nativeFullscreen,setNativeFullscreen} from '../desktop-fullscreen';
import {MonitorConnection,monitorEligible,type MonitorContext,type MonitorRow,type MonitorTransport} from '../monitor';
import {monitorPageLimit,monitorPresetChoices,monitorPresetGrid,monitorPresets,monitorPresetKey,monitorPresetLimit,monitorVisibleKey,readMonitorPreset,readMonitorVisible,writeMonitorPreset,writeMonitorVisible,type MonitorPreset} from '../monitor-layout';
import type {Device,HomeSnapshot} from '../types';
import {button,element} from './dom';
import {Tile} from './monitor-tile';
import {dismissOnBackdrop,dismissOutsideMenu} from './dialog-dismiss';
import './monitor-wall.css';
import {selectedMonitorMembers,type MonitorCatalog} from '../monitor-catalog';
import {cameraLensCount} from '../camera-profiles';
import {deviceVisible,readDeviceStatusFilter,type DeviceStatusFilter} from '../device-status-filter';
type WallScope=Pick<MonitorContext,'allHomes'|'memberHomes'|'homeNames'>;
type WallSelection={snapshot:HomeSnapshot;excluded:readonly string[];scope?:WallScope;account?:string};


export class MonitorWall {
 readonly root=element('main','monitor-wall');private grid=monitorGridView();private empty=element('div','monitor-empty','当前家庭暂无可显示的摄像头');
 private tiles=new Map<string,Tile>();private connection:MonitorConnection;private key='';private context?:MonitorContext;private paused=false;private presentationHidden=false;private enabled=false;private hoverTimer?:ReturnType<typeof setTimeout>;private observer:ResizeObserver;
 private detail?:{tile:Tile;revision:number;leaseId:string;root:HTMLDialogElement;closing?:boolean};private detailEpoch=0;private detailOpening=false;private detailClosing:Promise<void>=Promise.resolve();
 private selection?:WallSelection;
 private groupKey='';private order:string[]=[];private qualities=new Map<string,string>();private cellCounts=new Map<string,number>();
 private stalls=new Map<string,{count:number;at:number}>();
 private stallTimes=new Map<string,number>();
 private stateSince=new Map<string,{state:string;since:number}>();
 private openedAt=0;private hygiene?:ReturnType<typeof setInterval>;
 private restartTimer?:ReturnType<typeof setTimeout>;private lastRestart=0;private restartCooldown=30000;private restarts=0;
 private page=0;private pageCount=0;
 /** 用户明确要求的页码。刷新花名册时是从现有格子反推页码，但翻页必须尊重用户这一次的点击。 */
 private pageRequest?:number;
 private presetKey?:string;private preferredPreset?:MonitorPreset;private maxPreset:MonitorPreset=4;private preset:MonitorPreset=4;
 private visibleKey?:string;private chosenDids?:Set<string>;private picker?:HTMLDialogElement;
 /** 在线/离线筛选：与首页设备图标卡片共用同一份偏好。 */
 private statusFilter:DeviceStatusFilter=readDeviceStatusFilter();
 private deferredRoster=false;
 private fullscreenTile?:{tile:Tile;events:AbortController};
 private splitMenu?:{node:HTMLElement;host:HTMLElement;returnTo:HTMLElement;x:number;y:number;cleanup:()=>void};
 private pager=monitorPager(delta=>this.showPage(this.page+delta));
 constructor(private exit:()=>void,private error:(error:unknown)=>void,transport:MonitorTransport={create:api.createMonitor,read:api.readMonitor,retry:api.retryMonitor,stop:api.stopMonitor,command:api.monitorCommand,screenshot:api.monitorScreenshot,detailOpen:api.monitorDetailOpen,detailCommand:api.monitorDetailCommand,microphone:api.monitorMicrophone,detailClose:api.monitorDetailClose}){
  this.connection=new MonitorConnection(transport,rows=>this.apply(rows),error=>this.error(error),row=>{
   const detail=this.detail;
   return detail?.tile.device.did===row.did&&detail.revision===row.revision&&detail.tile.page.acceleratedReplay;
  });
  this.root.append(this.grid,this.empty,this.pager.root);this.root.setAttribute('aria-label','监控模式');
  this.empty.hidden=true;
  this.root.tabIndex=0;
  this.root.addEventListener('pointermove',e=>{if(e.clientY<60)this.reveal();});
  this.root.addEventListener('contextmenu',event=>{
   if((event.target as Element).closest('.monitor-detail'))return;
   event.preventDefault();this.openSplitMenu(event.clientX,event.clientY,event.target as HTMLElement);
  });
  this.root.addEventListener('keydown',event=>{
   if(event.key!=='ContextMenu'&&!(event.shiftKey&&event.key==='F10'))return;
   const target=event.target as HTMLElement;
   if(target.closest('.monitor-detail,.monitor-split-menu'))return;
   event.preventDefault();const box=target.getBoundingClientRect();this.openSplitMenu(box.left+12,box.top+12,target);
  });
  this.observer=new ResizeObserver(()=>this.layout());
 }
 get active():boolean{return this.enabled;}
 get blocksSuspension():boolean{return this.detailOpening||!!this.detail?.closing||[...this.tiles.values()].some(tile=>tile.blocksSuspension);}
 /** 当前在线/离线筛选。 */
 get status():DeviceStatusFilter{return this.statusFilter;}
 /** 切换在线/离线筛选：立刻重排九宫格，并记住这份选择。 */
 setStatusFilter(show:DeviceStatusFilter):void{
  this.statusFilter={...show};
  this.page=0;this.pageRequest=0;
  this.refreshSelection();
 }
 updateAll(view:MonitorCatalog):void {
  const members=selectedMonitorMembers(view);
  const memberHomes=Object.fromEntries(members.map(({home,device})=>[device.did,home.id]));
  const homeNames=Object.fromEntries(members.map(({home})=>[home.id,home.name]));
  this.update({homeId:members[0]?.home.id??'',generation:view.generation,devices:members.map(m=>m.device)},[],{allHomes:true,memberHomes,homeNames},view.scope);
 }
 update(snapshot:HomeSnapshot,excluded:readonly string[],scope?:WallScope,account?:string):void {
  this.selection={snapshot,excluded,scope,account};
  const excludedIds=new Set(excluded);
  // 在线/离线筛选与首页图标卡片共用同一份偏好：只看在线时离线的摄像头不进九宫格。
  const eligible=snapshot.devices.filter(d=>monitorEligible(d)&&!excludedIds.has(d.did)&&deviceVisible(d,this.statusFilter));
  // 勾选过就只显示勾选的那些；没勾过（没有存储）就是全部。
  const chosen=this.chosenDids;
  const byId=new Map((chosen?eligible.filter(d=>chosen.has(d.did)):eligible).map(device=>[device.did,device]));
  const homeId=scope?.allHomes?null:snapshot.homeId;
  const groupKey=JSON.stringify([account,homeId,snapshot.generation]),newGroup=groupKey!==this.groupKey;
  if(newGroup){
   this.closeSplitMenu();this.groupKey=groupKey;this.order=[];this.qualities.clear();this.page=0;
   this.presetKey=monitorPresetKey(account,homeId);this.preferredPreset=readMonitorPreset(this.presetKey);
   this.visibleKey=monitorVisibleKey(account,homeId);
   const stored=readMonitorVisible(this.visibleKey);
   this.chosenDids=stored?new Set(stored):undefined;
  }
  const seen=new Set(this.order);
  const order=[...this.order.filter(did=>byId.has(did)),...[...byId.keys()].filter(did=>!seen.has(did))];
  this.cellCounts=new Map(order.map(did=>[did,Math.max(1,cameraLensCount(byId.get(did)?.model??''))]));
  // A dual camera shows both lenses side by side, so it fills two cells of the split.
  const cells=order.reduce((total,did)=>total+(this.cellCounts.get(did)??1),0);
  // 默认按「刚好装下」的档位；超过九路时菜单放开到 36 路，让用户自己选更宽的分屏。
  const fitPreset=monitorPresetLimit(cells),maxPreset=monitorPresetChoices(cells),
        preset=this.preferredPreset&&this.preferredPreset<=maxPreset?this.preferredPreset:fitPreset;
  const pages=this.pagesFor(preset,order),pageCount=Math.max(1,pages.length);
  const anchor=this.tiles.keys().next().value;
  const anchorPage=anchor?pages.findIndex(page=>page.includes(anchor)):-1;
  // 翻页请求优先；其余情况（花名册刷新）留在原来那批格子所在的页。
  const requested=this.pageRequest;
  const page=requested!==undefined?Math.max(0,Math.min(requested,pageCount-1))
    :Math.max(0,Math.min(anchorPage>=0?anchorPage:this.page,pageCount-1));
  const visible=pages[page]??[];
  const devices=visible.map(did=>byId.get(did)!);
  const key=JSON.stringify([groupKey,devices.map(d=>[d.did,d.model,!!d.sharedReadOnly,scope?.memberHomes?.[d.did]])]);
  // A roster refresh may add or reorder pages while a tile owns active media work.
  // Defer that change unless a current device or its authorized route was removed.
  if(!newGroup&&this.key!==key&&this.pageBusy()&&[...this.tiles.values()].every(tile=>
   byId.get(tile.device.did)?.model===tile.device.model&&!!byId.get(tile.device.did)?.sharedReadOnly===!!tile.device.sharedReadOnly&&
   scope?.memberHomes?.[tile.device.did]===this.context?.memberHomes?.[tile.device.did])){
   this.deferredRoster=true;return;
  }
  this.deferredRoster=false;
  this.pageRequest=undefined;
  if(maxPreset!==this.maxPreset||order.length===0)this.closeSplitMenu(true);
  this.order=order;this.maxPreset=maxPreset;this.preset=preset;this.pageCount=pageCount;this.page=page;
  this.enabled=true;document.body.classList.add('monitor-mode');this.empty.hidden=devices.length>0;
  this.observer.observe(this.root);
  if(this.key!==key){
   this.leaveTileFullscreen();this.closeDetail(true);this.connection.close();for(const tile of this.tiles.values())tile.dispose();this.tiles.clear();this.stalls.clear();this.stallTimes.clear();this.stateSince.clear();this.grid.replaceChildren();this.key=key;this.context={homeId:snapshot.homeId,generation:snapshot.generation,...scope};
   this.openedAt=Date.now();this.startHygiene();
   for(const device of devices)this.addTile(device);
   if(devices.length){
    for(const tile of this.tiles.values())tile.setResourcePaused(this.paused,this.presentationHidden);
    this.connection.setPollingPaused(this.paused);
    this.connection.open(this.context,devices.map(d=>d.did));
   }
   this.reveal();
  }else for(const device of devices){const tile=this.tiles.get(device.did);if(tile)tile.device=device;}
  this.updatePagination();this.updateSplitMenu();this.layout();
 }
 private pageBusy():boolean{return this.detailOpening||!!this.detail||[...this.tiles.values()].some(tile=>tile.protectedWork);}
 private refreshSelection():void{
  const plan=this.selection;if(plan)this.update(plan.snapshot,plan.excluded,plan.scope,plan.account);
 }
 private resumeRoster():void{if(this.deferredRoster&&!this.paused&&!this.pageBusy())this.refreshSelection();}
 private pagesFor(preset:MonitorPreset,order:readonly string[]=this.order):string[][]{
  // 单页最多 16 路：再多后端会整组拒绝（"视频连接排队超时"/直接报错），
  // 表现就是所有格子一直转圈。所以档位只决定"想要多大格子"，实际按 16 切页。
  const capacity=Math.min(preset,monitorPageLimit);
  const pages:string[][]=[];let current:string[]=[],used=0;
  for(const did of order){
   const need=this.cellCounts.get(did)??1;
   if(current.length&&used+need>capacity){pages.push(current);current=[];used=0;}
   current.push(did);used+=need;
  }
  if(current.length)pages.push(current);
  return pages;
 }
 private splitBlocked(preset:MonitorPreset):boolean{
  if(!this.pageBusy())return false;
  const live=[...this.tiles.keys()];
  return !this.pagesFor(preset).some(page=>page.length===live.length&&page.every((did,index)=>did===live[index]));
 }
 private openSplitMenu(x:number,y:number,target:HTMLElement):void{
  if(!this.enabled||!this.order.length||this.paused||this.detail||this.detailOpening||
   document.fullscreenElement&&!this.outerFullscreen())return;
  const returnTo=target.closest<HTMLElement>('.monitor-tile')??this.root;
  this.dismissPopup();
  const counts=this.pickCounts();
  // 浏览器全屏时只有全屏元素子树会被渲染，菜单得挂进去才看得见。
  const host=document.fullscreenElement instanceof HTMLElement?document.fullscreenElement:this.root;
  const exit=this.fullscreenActive()?{label:'退出全屏',run:()=>this.exitFullscreen()}:undefined;
  const node=monitorSplitMenu(this.preset,this.maxPreset,value=>this.splitBlocked(value),value=>this.chooseSplit(value),()=>this.closeSplitMenu(true),
   {label:`选择摄像头（${counts.visible}/${counts.total}）`,open:()=>{void this.openCameraPicker();}},exit);
  host.append(node);
  this.splitMenu={node,host,returnTo,x,y,cleanup:dismissOutsideMenu(node,node,()=>this.closeSplitMenu())};
  this.positionSplitMenu();
  node.querySelector<HTMLButtonElement>('[aria-checked=true]')?.focus({preventScroll:true});
 }
 /** 全屏元素是不是九宫格自己（整面墙全屏或某一格全屏），别处全屏时不该接管右键。 */
 private outerFullscreen():boolean{
  const element=document.fullscreenElement;
  return !element||element===this.root||element===document.documentElement||this.root.contains(element);
 }
 /** 当前是否处在任意一种全屏里：整窗全屏、浏览器全屏、九宫格单格铺满。 */
 private fullscreenActive():boolean{
  return !!this.fullscreenTile||!!document.fullscreenElement||nativeFullscreen();
 }
 /** 右键菜单里的「退出全屏」：按由内到外的顺序退，单格铺满先回到整面墙。 */
 private exitFullscreen():void{void this.leaveFullscreen();}
 private async leaveFullscreen():Promise<void>{
  if(this.leaveTileFullscreen())return;
  try{
   if(document.fullscreenElement)await document.exitFullscreen();
   else if(nativeFullscreen())await setNativeFullscreen(false);
  }catch(error){this.error(error);}
 }
 private positionSplitMenu():void{
  if(!this.splitMenu)return;
  const {node,host,x,y}=this.splitMenu;
  const bounds=host.getBoundingClientRect();
  node.style.maxHeight=`${Math.max(0,bounds.height-12)}px`;
  const box=node.getBoundingClientRect();
  node.style.left=`${Math.max(bounds.left+6,Math.min(x,bounds.right-box.width-6))}px`;
  node.style.top=`${Math.max(bounds.top+6,Math.min(y,bounds.bottom-box.height-6))}px`;
 }
 private chooseSplit(preset:MonitorPreset):void{
  if(!this.splitMenu||this.paused||preset>this.maxPreset||this.splitBlocked(preset))return;
  const {returnTo}=this.splitMenu;this.closeSplitMenu();
  this.preferredPreset=preset;writeMonitorPreset(this.presetKey,preset);this.page=0;this.pageRequest=0;this.refreshSelection();
  (returnTo.isConnected?returnTo:this.root).focus({preventScroll:true});
 }
 private updateSplitMenu():void{
  const node=this.splitMenu?.node;if(!node)return;
  for(const option of node.querySelectorAll<HTMLButtonElement>('button')){
   const preset=monitorPresets.find(p=>String(p)===option.value);
   if(preset===undefined)continue;
   if(option.getAttribute('aria-checked')!==String(preset===this.preset)){this.closeSplitMenu(true);return;}
   const disabled=this.splitBlocked(preset);
   if(disabled&&document.activeElement===option)node.querySelector<HTMLButtonElement>('[aria-checked=true]')?.focus({preventScroll:true});
   if(option.disabled!==disabled)option.disabled=disabled;
  }
 }
 private closeSplitMenu(restoreFocus=false):boolean{
  const menu=this.splitMenu;if(!menu)return false;
  this.splitMenu=undefined;menu.cleanup();menu.node.remove();
  if(restoreFocus)(menu.returnTo.isConnected?menu.returnTo:this.root).focus({preventScroll:true});
  return true;
 }
 /** 分屏菜单里的「选择摄像头（已选/总数）」。 */
 private pickCounts():{visible:number;total:number}{
  const plan=this.selection;
  if(!plan)return {visible:0,total:0};
  const excluded=new Set(plan.excluded);
  const total=plan.snapshot.devices.filter(device=>monitorEligible(device)&&!excluded.has(device.did)&&deviceVisible(device,this.statusFilter)).length;
  return {visible:this.order.length,total};
 }
 /** 勾选要显示哪几台摄像头；勾一下立即生效并记住，下次打开还是这份选择。 */
 private async openCameraPicker():Promise<void>{
  if(!this.enabled||this.paused||this.detail||this.detailOpening)return;
  const plan=this.selection;if(!plan)return;
  this.closeSplitMenu();
  // 勾选面板挂在 body 上，浏览器全屏时看不见，先退回窗口再打开。
  if(this.fullscreenActive())await this.leaveFullscreen();
  if(!this.enabled)return;
  const excluded=new Set(plan.excluded);
  // 只列出当前筛选下的摄像头（只看在线时离线的不在这里），否则计数会和九宫格对不上。
  const devices=plan.snapshot.devices.filter(device=>monitorEligible(device)&&!excluded.has(device.did)&&deviceVisible(device,this.statusFilter));
  if(!devices.length)return;
  this.picker?.remove();
  // chosen 保留池外的旧选择，切回「全部」时它们还会回来。
  const chosen=new Set(this.chosenDids??devices.map(device=>device.did));
  const dialog=document.createElement('dialog');
  dialog.className='monitor-picker';
  dialog.setAttribute('aria-label','选择要显示的摄像头');
  const title=element('div','monitor-picker-title');
  const list=element('div','monitor-picker-list');
  const boxes=new Map<string,HTMLInputElement>();
  const selectedCount=()=>devices.filter(device=>chosen.has(device.did)).length;
  const sync=()=>{
   title.textContent=`选择摄像头（${selectedCount()}/${devices.length}）`;
   this.chosenDids=new Set(chosen);
   writeMonitorVisible(this.visibleKey,[...chosen]);
   this.page=0;this.pageRequest=0;this.refreshSelection();
  };
  title.textContent=`选择摄像头（${selectedCount()}/${devices.length}）`;
  for(const device of devices){
   const box=document.createElement('input');
   box.type='checkbox';
   box.checked=chosen.has(device.did);
   box.addEventListener('change',()=>{
    if(box.checked)chosen.add(device.did);else chosen.delete(device.did);
    sync();
   });
   boxes.set(device.did,box);
   const name=element('span','monitor-picker-name',device.name);
   const room=element('span','monitor-picker-room',device.roomName||'未分配房间');
   list.append(element('label','monitor-picker-row',box,name,room));
  }
  const all=button('全选','monitor-picker-action',()=>{for(const device of devices)chosen.add(device.did);for(const box of boxes.values())box.checked=true;sync();});
  const none=button('全不选','monitor-picker-action',()=>{for(const device of devices)chosen.delete(device.did);for(const box of boxes.values())box.checked=false;sync();});
  const done=button('完成','monitor-picker-action monitor-picker-done',()=>dialog.close());
  const actions=element('div','monitor-picker-actions',all,none,done);
  dialog.append(title,list,actions);
  dialog.addEventListener('close',()=>{dialog.remove();if(this.picker===dialog)this.picker=undefined;if(this.enabled)this.root.focus({preventScroll:true});});
  dismissOnBackdrop(dialog,()=>dialog.close());
  this.picker=dialog;
  document.body.append(dialog);
  dialog.showModal();
 }
 private showPage(page:number):void{
  const plan=this.selection;
  if(!plan||this.paused||this.fullscreenTile||this.pageBusy()||page<0||page>=this.pageCount||page===this.page)return;
  const focus=this.root.contains(document.activeElement);
  this.page=page;this.pageRequest=page;this.refreshSelection();
  if(focus)(this.pager.next.disabled?this.pager.previous:this.pager.next).focus({preventScroll:true});
 }
 private updatePagination():void{
  this.pager.update(this.page,this.pageCount,this.paused||this.pageCount>=2&&!this.fullscreenTile&&this.pageBusy(),!!this.fullscreenTile);
 }
 private apply(rows:MonitorRow[]):void {if(!this.enabled)return;const generation=this.connection.generation,now=Date.now();for(const row of rows){if(this.paused&&this.tiles.get(row.did)?.resourceIsPaused)continue;if(this.detail?.tile.device.did===row.did&&(row.revision!==this.detail.revision||['error','offline','closed'].includes(row.state)&&this.detail.tile.root.dataset.state!==row.state))this.closeDetail(true);this.tiles.get(row.did)?.update(row,generation);
  const since=this.stateSince.get(row.did);if(!since||since.state!==row.state)this.stateSince.set(row.did,{state:row.state,since:now});
 }this.resumeRoster();this.updatePagination();this.updateSplitMenu();}
 /** A tile that never leaves `connecting`/`waiting-frame` means the media group
  * itself is wedged (the device keeps its stream, the backend keeps awaiting
  * frames). Single-camera retries cannot repair that — only closing the group and
  * building it again, which is what leaving and reopening the wall does. */
 private startHygiene():void{
  if(this.hygiene!==undefined)return;
  this.hygiene=setInterval(()=>this.watchStalls(),5000);
 }
 private watchStalls():void{
  if(!this.enabled||this.paused||this.detail||this.detailOpening||this.restartTimer!==undefined)return;
  if(this.connection.ensurePolling())console.warn('[monitor] poll loop was idle, restarted');
  const now=Date.now();
  if(!this.openedAt||now-this.openedAt<45000)return;
  let stuck=false;
  for(const [did,tile] of this.tiles){
   const since=this.stateSince.get(did);
   if(!since||(since.state!=='connecting'&&since.state!=='waiting-frame'))continue;
   // The backend needs up to ~50 s to punch through a bad link (relay list 10 s,
   // punch 20+15 s, auth 15 s) and then up to 35 s for a first frame. A flat 45 s
   // deadline here tore the group down mid-handshake, so the rebuild restarted from
   // zero and the wall stayed black for as long as the network stayed bad.
   const budget=tile.protectedWork?180000:since.state==='connecting'?80000:50000;
   if(now-since.since<budget)continue;
   stuck=true;break;
  }
  // Nothing is wedged, so the next repair may again be as quick as a wall reopen.
  if(!stuck){this.restartCooldown=30000;return;}
  this.restart('stuck');
 }
 /** Exactly the repair a manual exit/reopen performs, without leaving the grid. */
 private restart(reason:string):void{
  if(!this.enabled||this.paused||!this.selection||this.restartTimer!==undefined)return;
  const now=Date.now();
  if(now-this.lastRestart<this.restartCooldown)return;
  this.lastRestart=now;++this.restarts;this.root.dataset.restarts=String(this.restarts);
  // A repair that keeps being needed (two cameras that really are offline) backs
  // off instead of tearing the whole wall down every few seconds.
  this.restartCooldown=Math.min(this.restartCooldown*2,120000);
  console.warn('[monitor] rebuilding media group:',reason);
  this.restartTimer=setTimeout(()=>{
   this.restartTimer=undefined;
   const plan=this.selection;
   if(!plan||!this.enabled||this.paused)return;
   this.closeSplitMenu();this.leaveTileFullscreen();void this.closeDetail(true);
   // Stop the group first; the next create awaits that stop, so the device frees
   // its stream before the roster is rebuilt from scratch.
   this.connection.close();
   for(const tile of this.tiles.values())tile.dispose();
   this.tiles.clear();this.stalls.clear();this.stallTimes.clear();this.stateSince.clear();this.grid.replaceChildren();
   this.key='';this.openedAt=0;this.page=0;
   this.update(plan.snapshot,plan.excluded,plan.scope,plan.account);
  },700);
 }
 private toggleFullscreenInWall(tile:Tile):boolean{
  if(this.fullscreenTile?.tile===tile)return this.leaveTileFullscreen();
  // Keep the existing outer fullscreen owner when inspecting a single tile.
  if(!nativeFullscreen()&&!document.fullscreenElement?.contains(this.root))return false;
  const events=new AbortController();
  const checkOuter=()=>{if(!nativeFullscreen()&&!document.fullscreenElement?.contains(this.root))this.leaveTileFullscreen();};
  window.addEventListener('desktop-fullscreen-state',checkOuter,{signal:events.signal});
  document.addEventListener('fullscreenchange',checkOuter,{signal:events.signal});
  this.closeSplitMenu();this.fullscreenTile={tile,events};this.root.classList.add('monitor-single-fullscreen');
  for(const other of this.tiles.values())other.root.inert=other!==tile;
  tile.setWallFullscreen(true);this.updatePagination();return true;
 }
 leaveTileFullscreen():boolean{
  const fullscreen=this.fullscreenTile;if(!fullscreen)return false;
  this.fullscreenTile=undefined;fullscreen.events.abort();this.root.classList.remove('monitor-single-fullscreen');
  for(const other of this.tiles.values())other.root.inert=false;
  fullscreen.tile.setWallFullscreen(false);this.updatePagination();return true;
 }
 private addTile(device:Device):void {
  const tile=this.createTile(device);this.tiles.set(device.did,tile);this.grid.append(tile.root);
 }
 private createTile(device:Device):Tile {
  const home=this.context?.memberHomes?.[device.did]??this.context?.homeId;
  const qualityKey=JSON.stringify([home,device.did,device.model]);
  const tile:Tile=new Tile(device,()=>this.connection.retry(device.did),()=>this.connection.decoderFailed(device.did),{
   initialQuality:this.qualities.get(qualityKey),
   fullscreenInWall:()=>this.toggleFullscreenInWall(tile),
   rememberQuality:quality=>{this.qualities.set(qualityKey,quality);},
   lensLayoutChange:()=>this.layout(),
   stalled:()=>this.stallTile(device.did),
   recovered:()=>this.stalls.delete(device.did),
   command:(revision,operation)=>this.connection.command(device.did,revision,operation),
   screenshot:(revision,png)=>this.connection.screenshot(device.did,revision,png),
   context:this.context?{homeId:this.context.memberHomes?.[device.did]??this.context.homeId,generation:this.context.generation,did:device.did}:undefined,
   label:this.context?.allHomes?`${device.name} · ${this.context.homeNames?.[this.context.memberHomes?.[device.did]??'']} · ${device.roomName||'未分配房间'}`:undefined,
   open:()=>{if(this.detail?.tile===tile)void this.closeDetail();else void this.openDetail(tile);},
   detailCommand:(revision,operation)=>{const d=this.detail;if(!d||d.tile!==tile||d.revision!==revision)throw Error('详情连接已关闭。');return this.connection.detailCommand(device.did,revision,d.leaseId,operation);},
   microphone:(revision,packet):Promise<void>=>{
    const d=this.detail;if(d&&d.tile===tile){if(d.revision!==revision)throw Error('对讲连接已关闭。');return this.connection.microphone(device.did,revision,d.leaseId,packet);}
    return this.connection.microphone(device.did,revision,null,packet);
   },
   beforeTalk:async()=>{await Promise.all([...this.tiles.values()].filter(other=>other!==tile).map(other=>other.page.stopTalk()));},
  });
  return tile;
 }
 /** Repair for a tile that stopped presenting frames.
  * A decoder that has wedged cannot be revived by a new stream on its own, which is
  * why only closing and reopening the wall ever brought the picture back. So the
  * tile is rebuilt exactly as a wall reopen would build it, and the backend stream
  * is restarted underneath it. Three failed repairs recreate the whole media group. */
 private stallTile(did:string):void{
  const previous=this.tiles.get(did);
  if(!previous||this.paused)return;
  const now=Date.now(),stall=this.stalls.get(did);
  const attempt=stall&&now-stall.at<180000?stall.count+1:1;
  this.stalls.set(did,{count:attempt,at:now});
  this.stallTimes.set(did,now);
  for(const [key,at] of this.stallTimes)if(now-at>60000)this.stallTimes.delete(key);
  // Several cameras going dark at once is not a per-camera fault: the shared media
  // group is wedged, so repair it the way a manual wall reopen would.
  if(this.stallTimes.size>=2){this.stalls.delete(did);this.restart('multi-stall');return;}
  // Repeated repairs that never hold: the single stream is not the problem either.
  if(attempt>=3){this.stalls.delete(did);this.restart('stalled');return;}
  this.connection.retryStream(did);
  // Never yank a tile that owns a recording or a talk session.
  if(previous.protectedWork)return;
  if(this.detail?.tile===previous)this.closeDetail(true);
  if(this.fullscreenTile?.tile===previous)this.leaveTileFullscreen();
  const next=previous.root.nextSibling,device=previous.device;
  previous.dispose();this.tiles.delete(did);this.stateSince.delete(did);
  const tile=this.createTile(device);
  this.tiles.set(did,tile);this.grid.insertBefore(tile.root,next);
  tile.setResourcePaused(this.paused,this.presentationHidden);
  this.layout();
 }
 private layoutFrame?:number;
 private layout():void {
  if(this.layoutFrame!==undefined)return;
  this.layoutFrame=requestAnimationFrame(()=>{
   this.layoutFrame=undefined;if(!this.enabled)return;
   sizeMonitorGrid(this.root,this.grid,this.preset,this.placeTiles());
   this.positionSplitMenu();
  });
 }
 /** Places every tile on the split grid; a dual camera spans two neighbouring cells so each lens gets its own cell. */
 private placeTiles():number {
  const {columns,rows}=monitorPresetGrid(this.preset);
  const taken=Array.from({length:rows},()=>new Array<boolean>(columns).fill(false));
  let used=0;
  for(const tile of this.tiles.values())used+=this.placeTile(tile,taken,columns,rows);
  return used;
 }
 private placeTile(tile:Tile,taken:boolean[][],columns:number,rows:number):number {
  if(columns>=2&&tile.dualLenses)for(let row=0;row<rows;row++)for(let column=0;column<columns-1;column++){
   if(taken[row][column]||taken[row][column+1])continue;
   taken[row][column]=taken[row][column+1]=true;tile.setSplitLenses(true);tile.placeCell(row,column,2);return 2;
  }
  for(let row=0;row<rows;row++)for(let column=0;column<columns;column++){
   if(taken[row][column])continue;
   taken[row][column]=true;tile.setSplitLenses(false);tile.placeCell(row,column,1);return 1;
  }
  return 0;
 }
 private async openDetail(tile:Tile):Promise<void>{
  if(!this.enabled||this.paused||this.fullscreenTile||document.fullscreenElement===tile.root||this.detail||this.detailOpening)return;this.closeSplitMenu();this.detailOpening=true;
  const epoch=++this.detailEpoch,revision=tile.routeRevision;
  try{await this.detailClosing;if(epoch!==this.detailEpoch||!this.enabled)return;const lease=await this.connection.detailOpen(tile.device.did,revision);if(epoch!==this.detailEpoch||!this.enabled||tile.routeRevision!==revision){void this.connection.detailClose(tile.device.did,revision,lease.leaseId).catch(()=>{});return;}
   const root=document.createElement('dialog');root.className='monitor-detail';root.setAttribute('aria-label',tile.device.name+'设备详情');root.addEventListener('cancel',e=>{e.preventDefault();this.handleEscape();});dismissOnBackdrop(root,()=>{if(this.detail?.root===root&&!tile.page.dismissPopup())void this.closeDetail();});root.append(tile.takeView());this.detail={tile,revision,leaseId:lease.leaseId,root};this.root.append(root);root.showModal();tile.page.activatePower(true);root.querySelector<HTMLButtonElement>('.page-icon-button')?.focus();
  }catch(error){if(epoch===this.detailEpoch)this.error(error);}finally{this.detailOpening=false;}
 }
 private async closeDetail(force=false):Promise<void>{
  ++this.detailEpoch;const d=this.detail;if(!d)return;
  if(!force){if(d.closing)return;d.closing=true;try{await d.tile.page.leaveDetail();}catch(error){this.error(error);}if(this.detail!==d)return;}
  this.detail=undefined;d.root.close();d.tile.returnView();d.root.remove();d.tile.root.focus({preventScroll:true});this.detailClosing=this.connection.detailClose(d.tile.device.did,d.revision,d.leaseId).catch(()=>{});
 }

 reveal():void {if(this.hoverTimer!==undefined)clearTimeout(this.hoverTimer);document.body.classList.add('monitor-controls-visible');this.hoverTimer=setTimeout(()=>{document.body.classList.remove('monitor-controls-visible');},2200);}
 setPaused(paused:boolean,presentationHidden=false):void {
  if(!paused&&!this.paused&&presentationHidden===this.presentationHidden)return;
  this.paused=paused;this.presentationHidden=presentationHidden;if(!this.enabled)return;
  if(paused){
   this.closeSplitMenu();
   for(const tile of this.tiles.values())tile.setResourcePaused(true);
   this.connection.setPollingPaused(!this.detailOpening&&[...this.tiles.values()].every(t=>t.resourceIsPaused));
   if(this.layoutFrame!==undefined)cancelAnimationFrame(this.layoutFrame);this.layoutFrame=undefined;
  }else{
   for(const tile of this.tiles.values())tile.setResourcePaused(false,presentationHidden);
   this.connection.setPollingPaused(false);
   this.openedAt=Date.now();
   this.resumeRoster();
   this.layout();
  }
  this.updatePagination();
 }
 dismissPopup():boolean{return this.closeSplitMenu(true)||(this.detail?this.detail.tile.page.dismissPopup():[...this.tiles.values()].some(tile=>tile.dismissOverlay()));}
 handleEscape():void {if(this.dismissPopup()||this.leaveTileFullscreen())return;if(document.fullscreenElement){void document.exitFullscreen().catch(this.error);}else if(this.detail){void this.closeDetail();}else this.exit();}
 close():void {
  this.closeSplitMenu();this.leaveTileFullscreen();this.deferredRoster=false;
  this.picker?.remove();this.picker=undefined;
  if(this.layoutFrame!==undefined)cancelAnimationFrame(this.layoutFrame);this.layoutFrame=undefined;
  if(this.hygiene!==undefined)clearInterval(this.hygiene);this.hygiene=undefined;
  if(this.restartTimer!==undefined)clearTimeout(this.restartTimer);this.restartTimer=undefined;
  this.stateSince.clear();this.stallTimes.clear();this.openedAt=0;this.restartCooldown=30000;
  this.enabled=false;void this.closeDetail(true);this.connection.close();for(const tile of this.tiles.values())tile.dispose();this.tiles.clear();this.grid.replaceChildren();this.observer.disconnect();this.key='';this.context=undefined;
  if(this.hoverTimer!==undefined)clearTimeout(this.hoverTimer);this.hoverTimer=undefined;document.body.classList.remove('monitor-mode','monitor-controls-visible');
  this.selection=undefined;this.groupKey='';this.order=[];this.qualities.clear();this.page=0;this.pageCount=0;this.pager.root.hidden=true;
 }
}
