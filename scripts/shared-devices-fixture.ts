// 共享设备条预览：只用于截图确认样式，不连云端。
import '../src/style.css';
import { sharedDevicesSection } from '../src/ui/shared-devices';
import type { Device, Home } from '../src/types';

const now = Date.now();
const home = (id: string, name: string): Home =>
  ({ id, name, ownerId: '777', rooms: [], shared: true } as Home);
const device = (did: string, name: string, model: string, roomName: string, online: boolean, sharedReadOnly = true): Device =>
  ({ did, name, model, roomName, roomId: roomName, online, sharedReadOnly } as Device);

const entries = [
  { home: home('h1', '爸妈家'), device: device('d1', '客厅空调', 'xiaomi.aircondition.mt6', '客厅', true, false) },
  { home: home('h1', '爸妈家'), device: device('d2', '主卧吸顶灯', 'yeelink.light.ceil30', '主卧', true, false) },
  { home: home('h2', '老房子'), device: device('d3', '阳台插座', 'chuangmi.plug.v3', '阳台', false, false) },
  { home: home('h2', '老房子'), device: device('d4', '门口摄像头', 'chuangmi.camera.049a01', '玄关', true) },
  { home: home('h3', '朋友家'), device: device('d5', '厨房净水器', 'xiaomi.waterpuri.lx20', '厨房', true) },
  // 别人只共享这一台设备、没共享整套家庭：副标题显示施主昵称。
  { home: home('shared:108204773', '共享设备'), device: device('d6', '散热风扇', 'cuco.plug.cp1', '阿刺', true, false) },
];

const root = document.getElementById('app')!;
root.style.padding = '18px 22px';
// 悬停其中一条，截图时能看到可点击的反馈。
root.append(sharedDevicesSection(entries, { onOpen: () => {} }));
const hover = new URLSearchParams(location.search).get('hover');
if (hover) {
  requestAnimationFrame(() => {
    const tile = [...document.querySelectorAll<HTMLElement>('.shared-device')]
      .find(node => node.querySelector('.shared-device-name')?.textContent === hover);
    tile?.classList.add('shared-device-hover');
  });
}
