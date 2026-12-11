import './shared-devices.css';
import {button,element} from './dom';
import {deviceArtwork} from './device-artwork';
import type {Device,Home} from '../types';

export interface SharedDeviceEntry{home:Home;device:Device}
export interface SharedDevicesOptions{
 /** 点开设备时用：这些设备属于共享家庭，不能拿当前家庭的上下文去控制。 */
 onOpen:(entry:SharedDeviceEntry)=>void;
}

/** 共享设备条：别人共享给我的家庭里的设备，并到首页显示，可直接点开控制。 */
export function sharedDevicesSection(entries:SharedDeviceEntry[],options:SharedDevicesOptions):HTMLElement{
 const section=element('section','shared-devices');
 section.setAttribute('aria-label','共享设备');
 const head=element('div','shared-devices-head',
  element('h2','shared-devices-title','共享设备'),
  element('span','shared-devices-count',`${entries.length} 台`));
 section.append(head,
  element('p','shared-devices-note','来自别人共享给我的家庭和设备，点开即可查看和操作；对方没给控制权的设备仍只能查看。'));
 const grid=element('div','shared-devices-grid');
 for(const entry of entries){
  const {home,device}=entry;
  const tile=element('button','shared-device');
  (tile as HTMLButtonElement).type='button';
  tile.dataset.online=device.online?'true':'false';
  tile.dataset.focusKey=`shared-device-${device.did}`;
  tile.title=`打开 ${device.name||device.model}（${home.name}）`;
  tile.addEventListener('click',()=>options.onOpen(entry));
  const art=element('span','shared-device-art');
  art.append(deviceArtwork(device));
  const body=element('div','shared-device-body',
   element('span','shared-device-name',device.name||device.model),
   element('span','shared-device-meta',[home.name,device.roomName].filter(Boolean).join(' · ')));
  const side=element('div','shared-device-side',
   element('span','shared-device-state',device.online?'在线':'离线'));
  if(device.sharedReadOnly)side.append(element('span','shared-device-tag','仅查看'));
  tile.append(art,body,side);
  grid.append(tile);
 }
 section.append(grid);
 return section;
}

/** 共享目录读取失败时的占位：说明读不到，并给一个重试入口，别让它静默消失。 */
export function sharedDevicesError(message:string,onRetry:()=>void):HTMLElement{
 const section=element('section','shared-devices');
 section.setAttribute('aria-label','共享设备');
 section.append(
  element('div','shared-devices-head',element('h2','shared-devices-title','共享设备')),
  element('p','shared-devices-note',message),
  button('重新读取','button shared-devices-retry',onRetry));
 return section;
}
