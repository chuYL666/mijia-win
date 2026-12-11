import {beforeEach,describe,expect,it,vi} from 'vitest';
import {deviceStatusFilter,deviceStatusMode,deviceVisible,readDeviceStatusFilter,writeDeviceStatusFilter} from './device-status-filter';

const saved=new Map<string,string>();
beforeEach(()=>{
 saved.clear();
 vi.stubGlobal('localStorage',{getItem:(key:string)=>saved.get(key)??null,setItem:(key:string,value:string)=>saved.set(key,value)});
});

describe('device status filter',()=>{
 it('maps a mode onto the online/offline pair',()=>{
  expect(deviceStatusFilter('all')).toEqual({online:true,offline:true});
  expect(deviceStatusFilter('online')).toEqual({online:true,offline:false});
  expect(deviceStatusFilter('offline')).toEqual({online:false,offline:true});
 });

 it('reads the mode back from the pair',()=>{
  expect(deviceStatusMode({online:true,offline:true})).toBe('all');
  expect(deviceStatusMode({online:true,offline:false})).toBe('online');
  expect(deviceStatusMode({online:false,offline:true})).toBe('offline');
  // Both off would show nothing, so it falls back to showing everything.
  expect(deviceStatusMode({online:false,offline:false})).toBe('all');
 });

 it('keeps a device visible only when its state is selected',()=>{
  const online={online:true},offline={online:false};
  expect(deviceVisible(online,{online:true,offline:false})).toBe(true);
  expect(deviceVisible(offline,{online:true,offline:false})).toBe(false);
  expect(deviceVisible(offline,{online:false,offline:true})).toBe(true);
  expect(deviceVisible(online,{online:false,offline:true})).toBe(false);
  expect(deviceVisible(online,{online:true,offline:true})).toBe(true);
  expect(deviceVisible(offline,{online:true,offline:true})).toBe(true);
 });

 it('round-trips the stored preference and recovers from bad data',()=>{
  writeDeviceStatusFilter({online:true,offline:false});
  expect(readDeviceStatusFilter()).toEqual({online:true,offline:false});
  localStorage.setItem('mijia.device-status-filter.v1','{"online":true');
  expect(readDeviceStatusFilter()).toEqual({online:true,offline:true});
 });
});
