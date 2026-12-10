import './shared-devices.css';
import {element} from './dom';
import {deviceArtwork} from './device-artwork';
import type {Device,Home} from '../types';

export interface SharedDeviceEntry{home:Home;device:Device}

/** 共享设备条：别人共享给我的家庭里的设备，先以只读形式并到首页显示。 */
export function sharedDevicesSection(entries:SharedDeviceEntry[]):HTMLElement{
 const section=element('section','shared-devices');
 section.setAttribute('aria-label','共享设备');
 const head=element('div','shared-devices-head',
  element('h2','shared-devices-title','共享设备'),
  element('span','shared-devices-count',`${entries.length} 台`));
 section.append(head,
  element('p','shared-devices-note','来自别人共享给我的家庭，开关与调节要在所属家庭里操作。'));
 const grid=element('div','shared-devices-grid');
 for(const {home,device} of entries){
  const tile=element('div','shared-device');
  tile.dataset.online=device.online?'true':'false';
  const art=element('span','shared-device-art');
  art.append(deviceArtwork(device));
  const body=element('div','shared-device-body',
   element('span','shared-device-name',device.name||device.model),
   element('span','shared-device-meta',[home.name,device.roomName].filter(Boolean).join(' · ')));
  const side=element('div','shared-device-side',
   element('span','shared-device-state',device.online?'在线':'离线'));
  if(device.sharedReadOnly)side.append(element('span','shared-device-tag','只读'));
  tile.append(art,body,side);
  grid.append(tile);
 }
 section.append(grid);
 return section;
}
