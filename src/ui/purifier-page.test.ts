import {describe,expect,it} from 'vitest';
import type {DevicePanel,Property,Service} from '../types';
import {purifierFilters,purifierUsage} from './purifier-page';
import lx32 from '../../src-tauri/src/fixtures/purifier-panel.json';

function property(siid:number,piid:number,name:string,unit:string,value:number,format='uint16'):Property{
 return {siid,piid,name,description:name,format,access:['read','notify'],unit,value} as unknown as Property;
}
function filterService(siid:number,life:number,left:number,description='filter'):Service{
 return {siid,name:'filter',description,actions:[],
  properties:[property(siid,1,'filter-life-level','percentage',life,'uint8'),property(siid,2,'filter-left-time','days',left)],
 } as unknown as Service;
}
/** Two unnamed cartridges and no incoming TDS: the layout of the 1200G models. */
function dualCartridge():DevicePanel{
 return {
  did:'d',model:'xiaomi.waterpuri.lx41',specType:'urn:miot-spec-v2:device:water-purifier:0000A013:xiaomi-lx41:1',unsupportedReason:null,
  services:[
   {siid:2,name:'water-purifier',description:'Water Purifier',actions:[],properties:[property(2,3,'temperature','celsius',21,'float')]},
   filterService(3,64,212),
   {siid:4,name:'tds-sensor',description:'TDS Sensor',actions:[],properties:[property(4,2,'tds-out','',12)]},
   filterService(5,97,660),
  ],
 } as unknown as DevicePanel;
}

describe('purifier filter cartridges',()=>{
 it('lists every cartridge with its remaining life',()=>{
  const filters=purifierFilters(dualCartridge());
  expect(filters.map(filter=>[filter.label,filter.life.siid,filter.life.value])).toEqual([['滤芯 1',3,64],['滤芯 2',5,97]]);
  expect(filters[0].left?.value).toBe(212);
 });
 it('reads the shipped lx32 panel with both cartridges',()=>{
  const filters=purifierFilters(lx32 as unknown as DevicePanel);
  expect(filters.map(filter=>[filter.life.siid,filter.life.value,filter.left?.value])).toEqual([[3,91,657],[5,58,1044]]);
 });
 it('names each cartridge the way the phone app does',()=>{
  const panel=dualCartridge();
  panel.services[1].description='PPC Filter';
  panel.services[3].description='RO 800 Filter Service';
  expect(purifierFilters(panel).map(filter=>filter.label)).toEqual(['复合滤芯 PPC','RO800G 反渗透滤芯']);
 });
 it('keeps the membrane capacity so two RO cartridges stay distinguishable',()=>{
  const panel=dualCartridge();
  panel.services[1].description='复合滤芯';
  panel.services[3].description='400G反渗透滤芯';
  const labels=purifierFilters(panel).map(filter=>filter.label);
  expect(labels).toEqual(['复合滤芯 PPC','RO400G 反渗透滤芯']);
 });
 it('keeps a cartridge whose firmware omitted the read access flag',()=>{
  const panel=dualCartridge();
  panel.services[1].properties[0].access=[];
  const filters=purifierFilters(panel);
  expect(filters.map(filter=>filter.life.siid)).toEqual([3,5]);
  expect(filters[0].life.value).toBe(64);
 });
 it('returns nothing when the model exposes no cartridge service',()=>{
  const panel=dualCartridge();
  panel.services=panel.services.filter(service=>service.name!=='filter');
  expect(purifierFilters(panel)).toEqual([]);
 });
});

describe('purifier water usage',()=>{
 it('reads the shipped usage counters and the RO lifetime flow',()=>{
  const usage=purifierUsage(lx32 as unknown as DevicePanel);
  expect([usage.output?.value,usage.duration?.value,usage.total?.value]).toEqual([853,18,2730]);
  expect([usage.output?.unit,usage.duration?.unit]).toEqual([null,'seconds']);
 });
 it('stays empty when the firmware publishes no usage service',()=>{
  const usage=purifierUsage(dualCartridge());
  expect([usage.output,usage.duration,usage.total]).toEqual([undefined,undefined,undefined]);
  expect(purifierUsage(undefined)).toEqual({});
 });
});
