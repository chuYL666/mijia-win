import {afterEach,describe,expect,it,vi} from 'vitest';
import {MonitorConnection,monitorEligible,monitorRetryDelay,type MonitorRow,type MonitorTransport} from './monitor';
import {CAMERA_READ_BATCH} from './camera-types';
import {monitorPresetChoices,monitorPresetGrid,monitorPresetKey,monitorPresetLimit,monitorVisibleKey,readMonitorPreset,readMonitorVisible,writeMonitorPreset,writeMonitorVisible} from './monitor-layout';
import {projectPreferences,type LocalPreferences} from './local-preferences';
import type {Device} from './types';
const device=(model:string,category='camera'):Device=>({did:model,model,name:model,online:true,roomId:'r',roomName:'r',specType:`urn:miot-spec-v2:device:${category}:0000:fixture:1`});
const tick=async()=>{for(let i=0;i<16;i++)await Promise.resolve();};
const deferred=<T>()=>{let resolve!:(v:T)=>void;return{promise:new Promise<T>(r=>resolve=r),resolve};};
const context={homeId:'h',generation:1};
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});
describe('monitor layout and selection',()=>{
 it('offers the first capacity that covers each roster, never above the 24-stream page limit',()=>{
  expect(Array.from({length:21},(_,n)=>monitorPresetLimit(n))).toEqual([4,4,4,4,4,9,9,9,9,9,16,16,16,16,16,16,16,20,20,20,20]);
  // 24 路是一屏上限（解码进程池）；20 台落在 20 路（5×4），21 台以上一律落在 24 路（6×4）。
  expect(monitorPresetLimit(200)).toBe(24);
  expect(monitorPresetLimit(25)).toBe(24);
  expect(monitorPresetLimit(21)).toBe(24);
 });
 it('lists only 4 / 9 / 16 / 20 / 24 / 36 in the menu',()=>{
  // 菜单不再按摄像头数量裁剪；默认档位仍走 monitorPresetLimit（刚好装下）。
  expect(Array.from({length:13},(_,n)=>monitorPresetChoices(n))).toEqual(new Array(13).fill(36));
  expect(monitorPresetChoices(2)).toBe(36);
  expect(monitorPresetChoices(10)).toBe(36);
  expect(monitorPresetChoices(200)).toBe(36);
  expect(monitorPresetLimit(12)).toBe(16);
  expect(monitorPresetLimit(4)).toBe(4);
  expect(monitorPresetLimit(5)).toBe(9);
 });
 it.each([[4,2],[9,3],[16,4]] as const)('gives %i routes an equal %i-by-%i square grid',(preset,side)=>expect(monitorPresetGrid(preset)).toEqual({rows:side,columns:side}));
 it('keeps the wall shapes the user asked for: 20 is 5x4, 24 is 6x4',()=>{
  expect(monitorPresetGrid(20)).toEqual({columns:5,rows:4});
  expect(monitorPresetGrid(24)).toEqual({columns:6,rows:4});
  expect(monitorPresetGrid(36)).toEqual({columns:6,rows:6});
 });
 it('remembers which cameras the user chose to show',()=>{
  const saved=new Map<string,string>();
  vi.stubGlobal('localStorage',{getItem:(key:string)=>saved.get(key)??null,setItem:(key:string,value:string)=>saved.set(key,value)});
  const key=monitorVisibleKey('a','home');
  expect(readMonitorVisible(key)).toBeUndefined();
  writeMonitorVisible(key,['x','y']);
  expect(readMonitorVisible(key)).toEqual(['x','y']);
  saved.set(key!,'{"bad":1}');
  expect(readMonitorVisible(key)).toBeUndefined();
 });
 it('remembers a preset independently for each account, home and aggregate view',()=>{
  const saved=new Map<string,string>();vi.stubGlobal('localStorage',{getItem:(key:string)=>saved.get(key),setItem:(key:string,value:string)=>saved.set(key,value)});
  const home=monitorPresetKey('a','home'),all=monitorPresetKey('a',null);
  writeMonitorPreset(home,4);writeMonitorPreset(all,9);writeMonitorPreset(undefined,4);
  expect([readMonitorPreset(home),readMonitorPreset(all),readMonitorPreset(monitorPresetKey('b','home')),readMonitorPreset(monitorPresetKey('a','other'))]).toEqual([4,9,undefined,undefined]);
  saved.set(home!,'3');expect(readMonitorPreset(home)).toBeUndefined();
  vi.stubGlobal('localStorage',{getItem:()=>{throw Error('blocked');},setItem:()=>{throw Error('blocked');}});
  expect(readMonitorPreset(home)).toBeUndefined();expect(()=>writeMonitorPreset(home,9)).not.toThrow();
 });
 it('includes ordinary offline cameras while excluding doorbells, peepholes and other devices',()=>{expect(monitorEligible({...device('xiaomi.camera.c302'),online:false})).toBe(true);for(const d of [device('madv.cateye.mi3iot'),device('fixture.camera.doorbell','video-doorbell'),device('fixture','doorbell'),device('cuco.plug.v3','outlet')])expect(monitorEligible(d)).toBe(false);});
 it('projects monitor defaults and exclusions independently of other home preferences',()=>{const base:LocalPreferences={hideOffline:true,dragLocked:false,splitSwitches:false,hiddenDeviceIds:[],homeHiddenDeviceIds:[],roomOrders:{}};let p=projectPreferences(base,{operation:'setMonitorExcluded',did:'a',excluded:true});p=projectPreferences(p,{operation:'setMonitorEnabled',value:true});expect(p.monitor).toEqual({enabled:true,excludedDeviceIds:['a']});expect(base.monitor).toBeUndefined();expect(p.hideOffline).toBe(true);p=projectPreferences(p,{operation:'setMonitorExcluded',did:'a',excluded:false});expect(p.monitor?.excludedDeviceIds).toEqual([]);});
 it('retries transient failure with bounded backoff, polls closed power without switching it and never retries permissions',()=>{expect([0,1,2,3,9].map(n=>monitorRetryDelay(undefined,'error',n))).toEqual([5000,15000,30000,60000,60000]);expect(monitorRetryDelay({kind:'permissionDenied',message:'',retryable:false},'error',0)).toBeUndefined();expect(monitorRetryDelay(undefined,'offline',0)).toBeUndefined();expect(monitorRetryDelay(undefined,'closed',5)).toBe(30000);});
});
describe('monitor async group ownership',()=>{
 function setup(){vi.useFakeTimers();const stopped:string[]=[],opened:string[][]=[],retry:string[]=[],rows:MonitorRow[][]=[];let sequence=0;let pending:ReturnType<typeof deferred<string>>|undefined;
  let reply:MonitorRow[]=[];const transport:MonitorTransport={create:async(_c,dids)=>{opened.push(dids);return pending?pending.promise:'group'+ ++sequence;},read:async()=>structuredClone(reply),stop:async(_c,id)=>{stopped.push(id);},retry:async(_c,_id,did)=>{retry.push(did);}};const client=new MonitorConnection(transport,r=>rows.push(r),()=>{});
  return{client,stopped,opened,retry,rows,setReply:(r:MonitorRow[])=>reply=r,delay:()=>pending=deferred<string>()};}
 it('stops a create that resolves after exit exactly once',async()=>{const s=setup(),p=s.delay();s.client.open(context,['a']);await tick();s.client.close();p.resolve('old');await tick();expect(s.stopped).toEqual(['old']);expect(s.rows).toEqual([]);});
 it('waits for old creation cleanup before reentering and never stops a new owner',async()=>{const s=setup(),p=s.delay();s.client.open(context,['a']);await tick();s.client.open({...context,generation:2},['b']);await tick();expect(s.opened).toHaveLength(1);p.resolve('old');await tick();expect(s.stopped).toEqual(['old']);expect(s.opened).toHaveLength(2);s.client.close();await tick();});
 it('keeps other cameras reading during isolated retries and cancels retry timers on close',async()=>{const s=setup();s.setReply([{did:'a',revision:1,state:'error',events:[],error:{kind:'network',message:'',retryable:true}},{did:'b',revision:1,state:'live',events:[]}]);s.client.open(context,['a','b']);await tick();await vi.advanceTimersByTimeAsync(5000);expect(s.retry).toEqual(['a']);expect(s.rows.some(r=>r.some(row=>row.did==='b'))).toBe(true);s.client.close();await vi.advanceTimersByTimeAsync(60000);expect(s.retry).toEqual(['a']);expect(s.stopped).toEqual(['group1']);});
 it('retains the original group and route through a minute without renderer reads',async()=>{
  const s=setup();s.setReply([{did:'a',revision:1,state:'live',events:[]}]);s.client.open(context,['a']);await tick();
  s.client.setPollingPaused(true);await vi.advanceTimersByTimeAsync(60000);expect(s.rows).toHaveLength(1);expect(s.stopped).toEqual([]);
  s.client.setPollingPaused(false);await tick();expect(s.rows).toHaveLength(2);expect(s.opened).toEqual([['a']]);expect(s.retry).toEqual([]);
  s.client.close();expect(s.stopped).toEqual(['group1']);
 });
 it('drains a full borrowed replay batch sooner and restores the normal wall interval',async()=>{
  vi.useFakeTimers();
  const events=Array.from({length:CAMERA_READ_BATCH},()=>({state:'media'}));
  let rows:MonitorRow[]=[{did:'a',revision:1,state:'live',events},{did:'b',revision:3,state:'live',events:[]}];
  const read=vi.fn(async()=>rows),stop=vi.fn(async()=>{}),retry=vi.fn(async()=>{});
  const client=new MonitorConnection({create:async()=>'group',read,stop,retry},()=>{},()=>{},row=>row.did==='b'&&row.revision===3);
  client.open(context,['a','b']);await tick();
  rows=[{did:'b',revision:3,state:'live',events}];
  await vi.advanceTimersByTimeAsync(99);expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);expect(read).toHaveBeenCalledTimes(2);
  rows=[{did:'b',revision:3,state:'live',events:[]}];
  await vi.advanceTimersByTimeAsync(16);expect(read).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(99);expect(read).toHaveBeenCalledTimes(3);
  expect(retry).not.toHaveBeenCalled();
  client.close();expect(stop).toHaveBeenCalledExactlyOnceWith(context,'group');
 });
 it('drops a read from before the latest visibility change and wakes immediately on the same viewer',async()=>{
  vi.useFakeTimers();const pending=deferred<MonitorRow[]>(),read=vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue([{did:'a',revision:2,state:'live',events:[]}]);
  const rows:MonitorRow[][]=[],client=new MonitorConnection({create:async()=>'same',read,retry:async()=>{},stop:async()=>{}},r=>rows.push(r),()=>{});
  client.open(context,['a']);await tick();for(let i=0;i<10;i++){client.setPollingPaused(true);client.setPollingPaused(false);}
  pending.resolve([{did:'a',revision:1,state:'error',events:[]}]);await tick();
  expect(read.mock.calls.map(call=>call[1])).toEqual(['same','same']);expect(rows.flat().map(row=>row.revision)).toEqual([2]);client.close();
 });
 it('ignores late camera revisions and clears all polling across home changes',async()=>{const s=setup();s.setReply([{did:'a',revision:5,state:'live',events:[]}]);s.client.open(context,['a']);await tick();s.setReply([{did:'a',revision:4,state:'error',events:[]}]);await vi.advanceTimersByTimeAsync(100);expect(s.rows.at(-1)).toEqual([]);s.client.close();const n=s.rows.length;await vi.advanceTimersByTimeAsync(1000);expect(s.rows).toHaveLength(n);});
 it('reconnects a failed decoder without the healthy native state canceling its timer',async()=>{const s=setup();s.setReply([{did:'a',revision:1,state:'live',events:[]},{did:'b',revision:1,state:'live',events:[]}]);s.client.open(context,['a','b']);await tick();s.client.decoderFailed('a');await vi.advanceTimersByTimeAsync(5000);expect(s.retry).toEqual(['a']);s.client.close();await vi.advanceTimersByTimeAsync(60000);expect(s.retry).toEqual(['a']);});
});
describe('monitor tile action ownership',()=>{
 it('routes aggregate tile actions to their real home while sharing one poll and stop',async()=>{
  vi.useFakeTimers();const calls:unknown[]=[],context={homeId:'first',generation:9,allHomes:true,memberHomes:{a:'first',b:'shared'}};
  const transport:MonitorTransport={create:async(c,dids)=>{calls.push(['create',c,dids]);return'aggregate';},read:async()=>[{did:'a',revision:1,state:'live',events:[]},{did:'b',revision:2,state:'live',events:[]}],retry:async()=>{},stop:async(c,id)=>{calls.push(['stop',c,id]);},command:async(c,id,did)=>{calls.push(['command',c.homeId,id,did]);return{state:'ready'};},detailOpen:async(c,id,did)=>{calls.push(['detail',c.homeId,id,did]);return{leaseId:'mock',features:{qualities:[],listen:false,talk:false,ptz:false,playback:false}};}};
  const client=new MonitorConnection(transport,()=>{},()=>{});client.open(context,['a','b']);await tick();await client.command('b',2,{kind:'listen',enabled:false});await client.detailOpen('b',2);client.close();await tick();
  expect(calls).toEqual([['create',context,['a','b']],['command','shared','aggregate','b'],['detail','shared','aggregate','b'],['stop',context,'aggregate']]);expect(vi.getTimerCount()).toBe(0);
 });
 function setup(){vi.useFakeTimers();const calls:unknown[]=[],pending=deferred<{state:string;streamRevision:number}>(),shot=deferred<null>();let rows:MonitorRow[]=[{did:'a',revision:2,state:'live',events:[]},{did:'b',revision:4,state:'live',events:[]}];
  const transport:MonitorTransport={create:async()=>'viewer',read:async()=>rows,retry:async()=>{},stop:async()=>{},command:async(c,id,did,revision,operation)=>{calls.push({c,id,did,revision,operation});return pending.promise;},screenshot:async(c,id,did,revision,png)=>{calls.push({c,id,did,revision,png});return shot.promise;}};
  const client=new MonitorConnection(transport,()=>{},()=>{});client.open(context,['a','b']);return{client,calls,pending,shot,setRows:(r:MonitorRow[])=>rows=r};
 }
 it('addresses only the chosen device, group and revision',async()=>{const s=setup();await tick();const result=s.client.command('b',4,{kind:'record',enabled:true,width:848,height:480});s.pending.resolve({state:'recording',streamRevision:0});expect(await result).toMatchObject({state:'recording'});expect(s.calls).toEqual([{c:context,id:'viewer',did:'b',revision:4,operation:{kind:'record',enabled:true,width:848,height:480}}]);s.client.close();});
 it('rejects absent routes and old camera revisions before sending',async()=>{const s=setup();await tick();await expect(s.client.command('a',1,{kind:'quality',quality:'hd'})).rejects.toMatchObject({kind:'staleContext'});await expect(s.client.screenshot('missing',1,'png')).rejects.toMatchObject({kind:'staleContext'});expect(s.calls).toHaveLength(0);s.client.close();});
 it('drops late operation completion after a route reconnect',async()=>{const s=setup();await tick();const result=s.client.command('a',2,{kind:'quality',quality:'hd'});const check=expect(result).rejects.toMatchObject({kind:'staleContext'});s.setRows([{did:'a',revision:3,state:'connecting',events:[]}]);await vi.advanceTimersByTimeAsync(100);s.pending.resolve({state:'quality',streamRevision:1});await check;s.client.close();});
 it('drops screenshot completion after exit and reentry',async()=>{const s=setup();await tick();const result=s.client.screenshot('a',2,'pixels');const check=expect(result).rejects.toMatchObject({kind:'staleContext'});s.client.open({...context,generation:2},['a']);s.shot.resolve(null);await check;await tick();s.client.close();});
});

describe('monitor decoder recovery',()=>{
 function setup(error?:{kind:string;message:string;retryable:boolean}){vi.useFakeTimers();let attempts=0,revision=1;const transport:MonitorTransport={create:async()=>'viewer',read:async()=>[{did:'a',revision,state:'live',events:[]}],stop:async()=>{},retry:async()=>{if(++attempts===1&&error)throw error;revision++;}};const client=new MonitorConnection(transport,()=>{},()=>{});client.open(context,['a']);return{client,get attempts(){return attempts;}};}
 it('keeps failed decoder recovery after a transient retry IPC error',async()=>{const s=setup({kind:'network',message:'temporary',retryable:true});await tick();s.client.decoderFailed('a');await vi.advanceTimersByTimeAsync(5000);expect(s.attempts).toBe(1);await vi.advanceTimersByTimeAsync(15000);expect(s.attempts).toBe(2);await vi.advanceTimersByTimeAsync(30000);expect(s.attempts).toBe(2);s.client.close();});
 it('does not retry a permanent permission failure',async()=>{const s=setup({kind:'permissionDenied',message:'denied',retryable:false});await tick();s.client.decoderFailed('a');await vi.advanceTimersByTimeAsync(60000);expect(s.attempts).toBe(1);s.client.close();});
 it('does not let waiting-frame polling cancel an already failed decoder retry',async()=>{vi.useFakeTimers();let retries=0;const client=new MonitorConnection({create:async()=>'viewer',read:async()=>[{did:'a',revision:1,state:'waiting-frame',events:[]}],retry:async()=>{retries++;},stop:async()=>{}},()=>{},()=>{});client.open(context,['a']);await tick();client.decoderFailed('a');await vi.advanceTimersByTimeAsync(5000);expect(retries).toBe(1);client.close();});
});

describe('monitor wall stall recovery',()=>{
 it('reopens the media group when polling dies so the wall never freezes',async()=>{
  vi.useFakeTimers();
  const stopped:string[]=[];let created=0;
  const transport:MonitorTransport={
   create:async()=>'group'+ ++created,
   read:async()=>{if(created===1)throw {kind:'staleContext',message:'group replaced',retryable:false};return [{did:'a',revision:9,state:'live',events:[]}];},
   stop:async(_c,_id)=>{stopped.push(_id);},
   retry:async()=>{},
  };
  const rows:MonitorRow[][]=[];
  const client=new MonitorConnection(transport,r=>rows.push(r),()=>{});
  client.open(context,['a']);await tick();
  expect(created).toBe(1);
  await vi.advanceTimersByTimeAsync(1500);await tick();await tick();
  expect(created).toBe(2);
  expect(stopped).toEqual(['group1']);
  expect(client.generation).toBe(2);
  expect(rows.at(-1)).toEqual([{did:'a',revision:9,state:'live',events:[]}]);
  client.close();await tick();
  expect(vi.getTimerCount()).toBe(0);
 });
 it('restarts a single stalled camera without recreating its neighbours',async()=>{
  const retry=vi.fn(async()=>{});
  const transport:MonitorTransport={create:async()=>'group',read:async()=>[{did:'a',revision:2,state:'live',events:[]},{did:'b',revision:2,state:'live',events:[]}],stop:async()=>{},retry};
  const client=new MonitorConnection(transport,()=>{},()=>{});
  client.open(context,['a','b']);await tick();
  client.retryStream('b');await tick();
  expect(retry).toHaveBeenCalledTimes(1);
  expect(retry.mock.calls[0]).toEqual([{...context,homeId:'h'},'group','b']);
  client.close();
 });
});
describe('monitor silent-stream recovery',()=>{
 it('reconnects a stream that authenticates but never delivers a frame',async()=>{
  vi.useFakeTimers();
  const retry=vi.fn(async()=>{});
  const transport:MonitorTransport={create:async()=>'group',read:async()=>[{did:'a',revision:1,state:'waiting-frame',events:[]}],stop:async()=>{},retry};
  const client=new MonitorConnection(transport,()=>{},()=>{});
  client.open(context,['a']);await tick();
  await vi.advanceTimersByTimeAsync(48000);
  expect(retry).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(4000);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(retry.mock.calls[0]).toEqual([{...context,homeId:'h'},'group','a']);
  client.close();await tick();
 });
 it('restarts the first-frame clock when a stream moves from connecting to waiting-frame',async()=>{
  vi.useFakeTimers();
  let state='connecting';
  const retry=vi.fn(async()=>{});
  const transport:MonitorTransport={create:async()=>'group',read:async()=>[{did:'a',revision:1,state,events:[]}],stop:async()=>{},retry};
  const client=new MonitorConnection(transport,()=>{},()=>{});
  client.open(context,['a']);await tick();
  // A slow punch is still inside its own budget, so it must not be torn down.
  await vi.advanceTimersByTimeAsync(50000);
  expect(retry).not.toHaveBeenCalled();
  state='waiting-frame';
  await vi.advanceTimersByTimeAsync(20000);
  // Only 20 s into the first-frame phase, not 70 s into a shared clock.
  expect(retry).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(32000);
  expect(retry).toHaveBeenCalledTimes(1);
  client.close();await tick();
 });
 it('escalates a still-black tile into a whole-group rebuild',async()=>{
  vi.useFakeTimers();
  const stopped:string[]=[],opened:string[][]=[];let created=0;
  const transport:MonitorTransport={create:async(_c,dids)=>{opened.push(dids);return 'group'+ ++created;},read:async()=>[{did:'a',revision:1,state:'live',events:[]}],stop:async(_c,id)=>{stopped.push(id);},retry:async()=>{}};
  const client=new MonitorConnection(transport,()=>{},()=>{});
  client.open(context,['a']);await tick();
  expect(opened).toEqual([['a']]);
  client.rebuildGroup();
  await vi.advanceTimersByTimeAsync(1600);await tick();await tick();
  expect(opened).toHaveLength(2);
  expect(stopped).toEqual(['group1']);
  expect(client.generation).toBe(2);
  client.close();await tick();
 });
});
