import {element} from './dom';

/** 成员头像：账号只给出预设序号或图片地址，缺图时用同色系的占位头像。 */
const palettes=[
 ['#dfe9ff','#3c6ff0'],
 ['#ffe8dd','#e5713d'],
 ['#e2f6e8','#2f9d5b'],
 ['#f1e6ff','#7a4fd0'],
 ['#e0f4f7','#1f8fa3'],
 ['#ffe9f2','#cf3f79'],
];

const cache=new Map<number,string>();
function placeholder(seed:number):string{
 const index=((seed%palettes.length)+palettes.length)%palettes.length;
 const hit=cache.get(index);
 if(hit)return hit;
 const [background,ink]=palettes[index]!;
 const svg=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">`+
  `<rect width="96" height="96" rx="48" fill="${background}"/>`+
  `<circle cx="48" cy="37" r="15" fill="${ink}"/>`+
  `<path d="M20 88c3-18 14-27 28-27s25 9 28 27z" fill="${ink}"/>`+
  `</svg>`;
 const url=`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
 cache.set(index,url);
 return url;
}

export function scaleAvatar(iconId?:string,accountPhoto?:string|null):HTMLImageElement{
 const image=element('img','scale-avatar');
 image.alt='';
 image.decoding='async';
 image.referrerPolicy='no-referrer';
 const preset=Number(iconId);
 const fallback=placeholder(Number.isFinite(preset)&&preset>0?preset-1:1);
 const photo=accountPhoto??(iconId?.startsWith('https://')?iconId:undefined);
 if(photo)image.addEventListener('error',()=>{image.src=fallback;},{once:true});
 image.src=photo??fallback;
 return image;
}
