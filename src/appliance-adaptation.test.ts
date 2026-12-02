import {describe,it,expect} from 'vitest';
import {applianceDetailCategory,applianceReadingPage,unavailableApplianceDetail} from './appliance-details';
import {presentationReady} from './device-presentation-route';
import type {Device,DevicePanel} from './types';

function toothbrushPanel():DevicePanel{
 return {
  did:'blt.3.16kl15dp45c00',model:'soocare.toothbrush.m1s',
  specType:'urn:miot-spec-v2:device:toothbrush:0000A07E:soocare-m1s:1',
  services:[
   {siid:1,name:'device-information',description:'Device Information',actions:[],events:[],
    properties:[{siid:1,piid:4,name:'firmware-revision',description:'Current Firmware Version',format:'string',
      access:['read'],unit:null,value:'1.1.4_0000',code:0,valueList:null,valueRange:null,unsupportedReason:null}]},
   {siid:2,name:'battery',description:'Battery',actions:[],events:[],
    properties:[{siid:2,piid:1,name:'battery-level',description:'Battery Level',format:'uint8',
      access:['read'],unit:'percentage',value:null,code:-704010000,
      lastReported:{value:57,updatedAt:1784173096,retrievedAt:1796223079},
      valueList:null,valueRange:[0,100,1],unsupportedReason:null}]},
  ],
 } as unknown as DevicePanel;
}

const device:Device={did:'blt.3.16kl15dp45c00',model:'soocare.toothbrush.m1s',name:'老婆牙刷',
  online:false,roomId:'',roomName:'出租屋客厅',
  specType:'urn:miot-spec-v2:device:toothbrush:0000A07E:soocare-m1s:1'} as Device;

describe('小家电适配',()=>{
 it('不再把牙刷整类拦成不可用',()=>{
  expect(applianceDetailCategory(device)).toBe('toothbrush');
  expect(unavailableApplianceDetail('toothbrush',device.model)).toBe(false);
  expect(applianceReadingPage('toothbrush')).toBe(true);
 });
 it('桌宠、网关类仍然保持不可用',()=>{
  expect(unavailableApplianceDetail('flowerpot','pio.flowerpot.ivy01')).toBe(true);
  expect(unavailableApplianceDetail('gateway','lumi.gateway.aqhm01')).toBe(true);
 });
 it('只有电量读数也算设备已就绪，页面不会卡在等待层',()=>{
  expect(presentationReady(device,toothbrushPanel())).toBe(true);
 });
});
