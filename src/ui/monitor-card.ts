import type {Device} from '../types';
import {applyCardMetrics} from './card-metrics';
import {button,element} from './dom';
import {officialIcon} from '../icons';
import {deviceArtwork} from './device-artwork';
import {cardSize,type CardSize} from '../card-size';
import './monitor-card.css';

export const MONITOR_CARD_ID='@monitor';

/** One tile replaces every camera card: the whole wall opens in its own window,
 * so the household grid never repeats six camera screens. Markup mirrors
 * `deviceCardView` so sizing, focus and drag geometry all reuse the same rules. */
export function monitorCardView(o:{devices:Device[];size?:CardSize;running:boolean;open:()=>void}):HTMLElement {
 const size=cardSize(o.size),online=o.devices.filter(device=>device.online).length;
 const card=element('article','device-card monitor-card');
 card.dataset.deviceId=MONITOR_CARD_ID;card.dataset.cardSize=size;card.dataset.focusKey=`device-${MONITOR_CARD_ID}`;card.tabIndex=-1;
 if(!online)card.classList.add('offline');
 const label=`监控九宫格，${o.devices.length} 台摄像头，${online} 台在线`;
 card.setAttribute('aria-label',`${label}，打开监控窗口`);
 card.setAttribute('aria-description','所有摄像头在一个九宫格窗口里集中查看');
 const entrance=button('','device-card-open',()=>o.open());
 entrance.setAttribute('aria-label',label);
 const art=element('span','device-artwork monitor-artwork');
 const wall=element('span','monitor-art-grid');
 const shown=o.devices.slice(0,4);
 for(const device of shown)wall.append(element('span','monitor-art-cell',deviceArtwork(device,'monitor-face')));
 while(wall.childElementCount<4)wall.append(element('span','monitor-art-cell monitor-art-empty',officialIcon('grid')));
 art.append(wall);
 const status=element('span',`device-status${online?' is-online':''}`,element('span','status-dot'));
 status.setAttribute('aria-hidden','true');
 // The camera count lives in the caption only: a badge on the artwork used to
 // overlap the thumbnails, and the second line already states it.
 const caption=[`${o.devices.length} 台摄像头`,online?`${online} 台在线`:`全部离线`].join(' · ');
 card.append(entrance,element('div','device-card-content',
  element('div','device-card-top',art,status),
  element('div','device-card-label',element('h3','','监控九宫格'),element('p','device-room',caption))));
 applyCardMetrics(card,240,192,size);
 card.addEventListener('keydown',event=>{
  if(event.target===card&&['Enter',' '].includes(event.key)){event.preventDefault();o.open();}
 });
 return card;
}
