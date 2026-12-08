export const monitorPresets=[4,9,16,20,24,36] as const;
export type MonitorPreset=typeof monitorPresets[number];

/** 一屏最多同时解码的摄像头数，跟后端解码进程池（`camera_decode::MAX_WORKERS`）
 *  和 `MAX_PAGE_CAMERAS` 保持一致。整组超过这个数会被直接拒掉，整面墙就永远转圈，
 *  所以分页必须按它切，而不是按用户选的分屏档位切。 */
export const monitorPageLimit=24;

/** 每种路数固定这么排（列 × 行）：20 = 5 列 4 行、24 = 6 列 4 行。
 *  24 正好等于一屏解码上限（`monitorPageLimit`），24 台摄像头一页铺满、不留空格。 */
const explicitGrids:Partial<Record<MonitorPreset,{columns:number;rows:number}>>={
 4:{columns:2,rows:2},
 9:{columns:3,rows:3},
 16:{columns:4,rows:4},
 20:{columns:5,rows:4},
 24:{columns:6,rows:4},
 36:{columns:6,rows:6},
};

export function monitorPresetLimit(count:number):MonitorPreset {
 return monitorPresets.find(preset=>preset>=Math.min(count,monitorPageLimit))??36;
}

/**
 * 分屏菜单里最多能选到哪一档。菜单始终列全 4 / 9 / 16 / 20 / 24 / 36，
 * 不再按摄像头数量裁剪——用户想铺几格就铺几格，空位显示为空格。
 * 默认用哪一档仍由 `monitorPresetLimit`（刚好装下）决定，不会因为放开上限就把画面拆散。
 */
export function monitorPresetChoices(_count:number):MonitorPreset {
 return 36;
}

export function monitorPresetGrid(preset:MonitorPreset):{columns:number;rows:number} {
 const fixed=explicitGrids[preset];
 if(fixed)return fixed;
 const side=Math.ceil(Math.sqrt(preset));
 return {columns:side,rows:side};
}

export function monitorPresetKey(account:string|undefined,homeId:string|null):string|undefined {
 if(account)return `mijia.monitor-preset.v1:${JSON.stringify([account,homeId])}`;
}

export function readMonitorPreset(key:string|undefined):MonitorPreset|undefined {
 if(!key)return;
 try{const value=localStorage.getItem(key);return monitorPresets.find(preset=>String(preset)===value);}catch{/* The wall still works without storage. */}
}

export function writeMonitorPreset(key:string|undefined,preset:MonitorPreset):void {
 if(key)try{localStorage.setItem(key,String(preset));}catch{/* Keep the selection for the current wall. */}
}

/** 用户勾选过、想显示的摄像头；`undefined` 表示还没筛过（全部显示）。 */
export function monitorVisibleKey(account:string|undefined,homeId:string|null):string|undefined {
 if(account)return `mijia.monitor-visible.v1:${JSON.stringify([account,homeId])}`;
}

export function readMonitorVisible(key:string|undefined):string[]|undefined {
 if(!key)return;
 try{
  const raw=localStorage.getItem(key);
  if(raw===null)return;
  const value=JSON.parse(raw);
  return Array.isArray(value)?value.filter(item=>typeof item==='string'):undefined;
 }catch{/* A broken entry simply means "show everything". */}
}

export function writeMonitorVisible(key:string|undefined,dids:readonly string[]):void {
 if(key)try{localStorage.setItem(key,JSON.stringify([...dids]));}catch{/* Keep the selection for the current wall. */}
}
