import {describe,expect,it} from 'vitest';
import type {DevicePanel,Property,Service} from '../types';
import {familyLabel,payloadMeasurements,scaleCapabilities,scaleMembers} from './scale-model';

function property(siid:number,piid:number,name:string,format:string,value?:unknown):Property{
 return {siid,piid,name,description:name,format,access:['read'],value:value as Property['value']};
}
function service(siid:number,name:string,properties:Property[]):Service{
 return {siid,name,description:name,properties,actions:[]};
}
function panel(services:Service[]):DevicePanel{
 return {did:'scale-did',model:'test.scales.model',services};
}

describe('scale capabilities follow the published model description', () => {
 it('reads a multi-user BLE scale as weight + composition + claim', () => {
  const capabilities=scaleCapabilities(panel([
   service(2,'scale',[property(2,1,'unit','uint8'),property(2,4,'real-weight','uint16')]),
   service(6,'user-management',[property(6,8,'user-id','uint8')]),
   service(8,'online-data',[property(8,1,'weight-data','string'),property(8,2,'body-composition','string')]),
   service(9,'offline-data',[property(9,1,'report-offline-data','string')]),
  ]));
  expect(capabilities).toEqual({weight:true,bodyComposition:true,history:true,claim:true,family:'multi-user'});
  expect(familyLabel(capabilities.family)).toBe('多成员体脂秤');
 });

 it('reads a Wi-Fi body-fat scale without claiming support', () => {
  const capabilities=scaleCapabilities(panel([
   service(2,'scale',[property(2,1,'body-weight','float')]),
   service(6,'body-composition',[property(6,1,'hbp','string')]),
  ]));
  expect(capabilities).toMatchObject({weight:true,bodyComposition:true,claim:false,family:'body-fat'});
 });

 it('keeps a weight-only scale free of composition and claim blocks', () => {
  const capabilities=scaleCapabilities(panel([
   service(2,'scale',[property(2,1,'weight-impedance-pulse','uint32')]),
   service(6,'wl-scale',[property(6,11,'upload-weight','uint32')]),
  ]));
  expect(capabilities).toMatchObject({weight:true,bodyComposition:false,claim:false,history:true,family:'body-weight'});
 });

 it('reports no readings when the model publishes nothing', () => {
  const capabilities=scaleCapabilities(panel([service(2,'scale',[])]));
  expect(capabilities).toEqual({weight:false,bodyComposition:false,history:false,claim:false,family:'unknown'});
 });
});

describe('device payloads become claimable measurements', () => {
 it('reads a JSON record list with grams and millisecond time', () => {
  const into=payloadMeasurements(JSON.stringify([
   {weight:59300,unit:'g',time:1795786297000,userid:2,body_fat_rate:13.6,body_score:80},
   {weight:61.2,time:1795700000},
  ]));
  const records=[...into.values()].sort((a,b)=>a.time-b.time);
  expect(records).toHaveLength(2);
  expect(records[0]).toMatchObject({time:1795700000,weight:61.2,userId:null});
  expect(records[1]).toMatchObject({time:1795786297,weight:59.3,userId:'2'});
  expect(records[1]!.key).toBe('1795786297:2:59.3');
  expect(records[1]!.metrics.map(metric=>metric.label)).toEqual(['体脂率','身体得分']);
 });

 it('reads the key:value form firmware also sends', () => {
  const into=payloadMeasurements('weight:58.4;time:1795780000;user_id:7');
  const record=[...into.values()][0]!;
  expect(record).toMatchObject({weight:58.4,time:1795780000,userId:'7'});
 });

 it('ignores payloads without a usable weight', () => {
  expect([...payloadMeasurements('{"step":12,"userid":1}').values()]).toHaveLength(0);
 });
});

describe('registered scale members', () => {
 it('reads the user info list the scale keeps on board', () => {
  const members=scaleMembers(panel([
   service(13,'syncinfo',[property(13,5,'userinfolist','string',JSON.stringify([
    {userid:1,height:172,weight:63},
    {userid:2,name:'妈妈',height:160,weight:52},
   ]))]),
  ]));
  expect(members).toEqual([
   {id:'1',label:'成员 1',height:172,weight:63},
   {id:'2',label:'妈妈',height:160,weight:52},
  ]);
 });
});
