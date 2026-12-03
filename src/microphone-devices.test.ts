import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {rankMicrophones,resolveMicrophoneId,storeMicrophoneId,storedMicrophoneId} from './microphone-devices';

const device=(deviceId:string,label:string,kind:MediaDeviceKind='audioinput'):MediaDeviceInfo=>({deviceId,label,kind,groupId:'g',toJSON:()=>({})} as MediaDeviceInfo);

function stubDevices(devices:readonly MediaDeviceInfo[]):void{
 vi.stubGlobal('navigator',{mediaDevices:{enumerateDevices:async()=>[...devices]}});
}

/** The test environment is plain node: localStorage has to be provided. */
function stubStorage():Map<string,string>{
 const store=new Map<string,string>();
 vi.stubGlobal('localStorage',{
  getItem:(key:string)=>store.get(key)??null,
  setItem:(key:string,value:string)=>{store.set(key,value);},
  removeItem:(key:string)=>{store.delete(key);},
  clear:()=>store.clear(),
 });
 return store;
}

beforeEach(()=>{stubStorage();});
afterEach(()=>{vi.unstubAllGlobals();});

describe('microphone ranking',()=>{
 it('prefers the built-in array over a webcam microphone',()=>{
  const ranked=rankMicrophones([device('webcam','USB Camera Microphone'),device('array','麦克风阵列 (Realtek(R) Audio)')]);
  expect(ranked[0]).toEqual({deviceId:'array',label:'麦克风阵列 (Realtek(R) Audio)',builtin:true});
  expect(ranked[1].builtin).toBe(false);
 });

 it('pushes virtual cables and loopbacks to the end',()=>{
  const ranked=rankMicrophones([device('mix','立体声混音 (Realtek)'),device('mic','内置麦克风')]);
  expect(ranked.map(entry=>entry.deviceId)).toEqual(['mic','mix']);
 });

 it('keeps Windows aliases behind real devices',()=>{
  const ranked=rankMicrophones([device('default','默认设备'),device('mic','Microphone Array')]);
  expect(ranked.map(entry=>entry.deviceId)).toEqual(['mic','default']);
 });

 it('numbers unlabelled devices instead of showing blank entries',()=>{
  expect(rankMicrophones([device('a',''),device('b','')]).map(entry=>entry.label)).toEqual(['麦克风 1','麦克风 2']);
 });

 it('ignores outputs and video inputs',()=>{
  expect(rankMicrophones([device('speaker','扬声器','audiooutput')]).length).toBe(0);
 });
});

describe('microphone preference',()=>{
 it('keeps a pinned device that still exists',async()=>{
  stubDevices([device('array','麦克风阵列'),device('webcam','USB Camera Microphone')]);
  storeMicrophoneId('webcam');
  expect(await resolveMicrophoneId()).toBe('webcam');
 });

 it('falls back to the built-in array when the pinned device disappeared',async()=>{
  stubDevices([device('array','麦克风阵列'),device('webcam','USB Camera Microphone')]);
  storeMicrophoneId('unplugged');
  expect(await resolveMicrophoneId()).toBe('array');
  expect(storedMicrophoneId()).toBe('');
 });

 it('lets Windows decide when no device is exposed',async()=>{
  stubDevices([]);
  expect(await resolveMicrophoneId()).toBe('');
 });
});
