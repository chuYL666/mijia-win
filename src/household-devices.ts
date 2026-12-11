import type {Device,Home} from './types';
import {api} from './api';

/** 一个家庭的设备清单：合并显示时按家庭分组，共享家庭会带上 shared 标记。 */
export interface HouseholdDevices{home:Home;devices:Device[];error?:{message:string}|null}

/** 一台共享设备的开关通道与当前读数：看板清单用它显示状态并原地开关。 */
export interface SharedSwitch{did:string;siid:number;piid:number;on:boolean|null}

/** 别人共享给我的家庭里的设备，同一个 did 只认第一次出现的那个家庭。 */
export function sharedMembers(homes:HouseholdDevices[]):{home:Home;device:Device}[]{
 const seen=new Set<string>();
 return homes
  .filter(household=>household.home.shared&&!household.error)
  .flatMap(household=>household.devices.map(device=>({home:household.home,device})))
  .filter(({device})=>{if(seen.has(device.did))return false;seen.add(device.did);return true;});
}

/** 账号级设备目录：登录后拉一次，切换家庭不必重拉。 */
export class HouseholdDevicesController{
 data?:HouseholdDevices[];loading=false;error='';
 private scope:string|null=null;private epoch=0;private flight?:Promise<void>;
 constructor(private changed:()=>void,private transport={load:api.accountDevices}){}
 setAccount(scope:string|null):void{
  if(scope===this.scope)return;
  this.scope=scope;++this.epoch;this.data=undefined;this.flight=undefined;this.loading=false;this.error='';
 }
 load(force=false):Promise<void>{
  if(!this.scope)return Promise.resolve();
  if(this.flight&&!force)return this.flight;
  const epoch=this.epoch;
  this.loading=true;this.error='';
  const flight=this.transport.load()
   .then(data=>{if(epoch===this.epoch)this.data=data;})
   .catch(()=>{if(epoch===this.epoch)this.error='共享设备读取失败，请重试';})
   .finally(()=>{if(epoch===this.epoch){this.loading=false;if(this.flight===flight)this.flight=undefined;}this.changed();});
  this.flight=flight;this.changed();
  return flight;
 }
}
