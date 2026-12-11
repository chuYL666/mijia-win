/** 设备在线状态的筛选偏好：首页设备图标卡片与九宫格摄像头共用同一个开关。 */
export interface DeviceStatusFilter{online:boolean;offline:boolean}

const KEY='mijia.device-status-filter.v1';
const ALL:DeviceStatusFilter={online:true,offline:true};

/** 筛选模式：全部 / 只看在线 / 只看离线。 */
export type DeviceStatusMode='all'|'online'|'offline';

export function deviceStatusMode(show:DeviceStatusFilter):DeviceStatusMode{
 if(show.online&&show.offline)return 'all';
 if(show.online)return 'online';
 if(show.offline)return 'offline';
 return 'all';
}

export function deviceStatusFilter(mode:DeviceStatusMode):DeviceStatusFilter{
 if(mode==='online')return {online:true,offline:false};
 if(mode==='offline')return {online:false,offline:true};
 return {online:true,offline:true};
}

/** 读取偏好；坏数据或没存过时恢复成「全部」。 */
export function readDeviceStatusFilter():DeviceStatusFilter{
 try{
  const raw=localStorage.getItem(KEY);
  if(raw){
   const value=JSON.parse(raw);
   if(typeof value?.online==='boolean'&&typeof value?.offline==='boolean')return {online:value.online,offline:value.offline};
  }
 }catch{/* 坏数据就恢复全选 */}
 return {online:ALL.online,offline:ALL.offline};
}

export function writeDeviceStatusFilter(show:DeviceStatusFilter):void{
 try{localStorage.setItem(KEY,JSON.stringify(show));}catch{/* 存不下也只影响下次启动 */}
}

/** 这台设备在当前筛选下要不要显示。 */
export function deviceVisible(device:{online:boolean},show:DeviceStatusFilter):boolean{
 return show[device.online?'online':'offline'];
}
