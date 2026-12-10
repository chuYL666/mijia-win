// 设备分类的唯一判定口径：桌面看板与安卓看板共用，避免两套前端各写一份正则而漂移。
import type {Device} from './types';

/** 灯：型号或 specType 里带 light 段。 */
export function isLight(device:Device):boolean{
 return /\.light\.|\.light$|:light:/.test(`${device.model}:${device.specType??''}`);
}

/** 空调：空调型号与空调伴侣都算。 */
export function isAir(device:Device):boolean{
 return /air-conditioner|airconditioner|\.acpartner\./.test(`${device.specType??''}:${device.model}`);
}

/** 插座/开关插座。 */
export function isPlug(device:Device):boolean{
 return /plug|outlet|socket/.test(`${device.model}:${device.specType??''}`);
}

/** 窗帘/卷帘/晾衣升降帘：型号或 specType 带 curtain 段。 */
export function isCurtain(device:Device):boolean{
 return /curtain/.test(`${device.model}:${device.specType??''}`);
}

export interface DeviceCounts{
 online:number;
 total:number;
 lights:number;
 airs:number;
 plugs:number;
 monitors:number;
}

/** 概览只统计账号里真实存在的设备，不做推测。 */
export function overviewCounts(devices:Device[],monitorCount:number):DeviceCounts{
 return {
  online:devices.filter(device=>device.online).length,
  total:devices.length,
  lights:devices.filter(isLight).length,
  airs:devices.filter(isAir).length,
  plugs:devices.filter(isPlug).length,
  monitors:monitorCount,
 };
}