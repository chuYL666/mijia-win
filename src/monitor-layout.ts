export const monitorPresets=[1,4,6,8,9,13,16,18,27,36] as const;
export type MonitorPreset=typeof monitorPresets[number];

/** 18/27/36 路按「横排铺开」排，而不是开平方：6×3、9×3、6×6。 */
const explicitGrids:Partial<Record<MonitorPreset,{columns:number;rows:number}>>={
 18:{columns:6,rows:3},
 27:{columns:9,rows:3},
 36:{columns:6,rows:6},
};

export function monitorPresetLimit(count:number):MonitorPreset {
 return monitorPresets.find(preset=>preset>=count)??36;
}

/**
 * 分屏菜单里最多能选到哪一档。九路（经典九宫格）始终可选；超过九路再放开到 36 路，
 * 让用户自己决定一屏铺多少格。只求一屏装得下时仍由 `monitorPresetLimit` 给默认值，
 * 不会因为放开上限就把画面拆散。
 */
export function monitorPresetChoices(count:number):MonitorPreset {
 return count>9?36:9;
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
