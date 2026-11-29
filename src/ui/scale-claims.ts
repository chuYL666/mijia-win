import type {ScaleMeasurement} from './scale-model';

/** 认领只写本机：桌面端不改写设备登记信息，也不向账号回写。 */
export interface ScaleClaim{member:string;at:number}
export type ScaleClaims=Record<string,ScaleClaim>;

const VERSION=1;
function storageKey(did:string):string{return `mijia.scale-claims.v${VERSION}:${did}`;}

export function claimKey(measurement:ScaleMeasurement):string{
 return measurement.time?`${measurement.time}:${measurement.userId??'-'}`:measurement.key;
}

export function loadClaims(did:string):ScaleClaims{
 try{
  const raw=localStorage.getItem(storageKey(did));
  if(!raw)return {};
  const parsed:unknown=JSON.parse(raw);
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return {};
  const claims:ScaleClaims={};
  for(const [key,value] of Object.entries(parsed as Record<string,unknown>)){
   if(!value||typeof value!=='object')continue;
   const member=(value as {member?:unknown}).member;
   const at=(value as {at?:unknown}).at;
   if(typeof member==='string'&&member)claims[key]={member,at:typeof at==='number'&&Number.isFinite(at)?at:0};
  }
  return claims;
 }catch{return {};}
}

export function saveClaim(did:string,key:string,member:string|null):ScaleClaims{
 const claims=loadClaims(did);
 if(member)claims[key]={member,at:Date.now()};
 else delete claims[key];
 try{localStorage.setItem(storageKey(did),JSON.stringify(claims));}catch{/* 存储不可用时只在本次渲染里生效 */}
 return claims;
}
