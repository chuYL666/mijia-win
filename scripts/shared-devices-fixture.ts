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
  { home: home('h1', '爸妈家'), device: device('d1', '客厅空调', 'xiaomi.aircondition.mt6', '客厅', true) },
  { home: home('h1', '爸妈家'), device: device('d2', '主卧吸顶灯', 'yeelink.light.ceil30', '主卧', true) },
  { home: home('h2', '老房子'), device: device('d3', '阳台插座', 'chuangmi.plug.v3', '阳台', false) },
  { home: home('h2', '老房子'), device: device('d4', '门口摄像头', 'chuangmi.camera.049a01', '玄关', true) },
  { home: home('h3', '朋友家'), device: device('d5', '厨房净水器', 'xiaomi.waterpuri.lx20', '厨房', true) },
];

const root = document.getElementById('app')!;
root.style.padding = '18px 22px';
root.append(sharedDevicesSection(entries));
