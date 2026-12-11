// 首页卡片网格预览：自家设备 + 别人共享的设备并排，共享设备也是标准电源卡。
// 只用于截图确认样式，不连云端。
import '../src/style.css';
import '../src/theme.css';
import '../src/ui/app-font.css';
import '../src/ui/home-card.css';
import {deviceCardView} from '../src/ui/device-card-view';
import {sizeDeviceGrid} from '../src/ui/device-grid';
import {deviceArtwork} from '../src/ui/device-artwork';
import type {CardSize} from '../src/card-size';
import type {Device,HomeCardEntry} from '../src/types';

document.documentElement.dataset.theme = 'dark';
const style = document.createElement('style');
style.textContent = `body{margin:0;background:var(--home-background,#142d40);}
#fixture{padding:22px 24px}
.device-grid{display:grid;grid-template-columns:repeat(var(--grid-columns,4),minmax(0,1fr));gap:12px;align-content:start}
.device-card h3,.device-room{margin:0}`;
document.head.append(style);

const device = (did: string, name: string, model: string, roomName: string, online: boolean): Device =>
  ({did, name, model, roomName, roomId: roomName, online} as Device);

/** 自家设备：和 App 里一样来自 homeCards 的电源卡。 */
const mine: {device: Device; on: boolean | null; enabled: boolean}[] = [
  {device: device('l1', '吊扇', 'yeelink.light.ceil30', '出租屋卧室', true), on: false, enabled: true},
  {device: device('l2', '灯', 'yeelink.light.ceil30', '出租屋客厅', true), on: false, enabled: true},
  {device: device('a1', '空调插座', 'cuco.plug.cp1', '出租屋卧室', true), on: false, enabled: true},
  {device: device('p1', 'NAS 电量插座', 'chuangmi.plug.212a01', '出租屋卧室', true), on: true, enabled: true},
];

/** 别人共享的设备：合成出来的电源卡，副标题是「施主 · 设备房间」。 */
const shared: {device: Device; on: boolean | null; enabled: boolean; caption: string}[] = [
  {device: device('s1', '散热风扇', 'cuco.plug.cp1', '阿莉家', true), on: true, enabled: true, caption: '阿莉 · 共享设备'},
  {device: device('s2', '阳台灯', 'yeelink.light.ceil30', '阿莉家', true), on: false, enabled: true, caption: '阿莉 · 阳台'},
  {device: device('s3', '爸妈家插座', 'chuangmi.plug.v3', '爸妈家', false), on: null, enabled: false, caption: '爸妈家 · 客厅'},
];

const grid = document.getElementById('app')!;
const ids: string[] = [];
const add = (device: Device, on: boolean | null, enabled: boolean, caption: string, sharedCard: boolean) => {
  const shortcut = {
    did: device.did, kind: 'power', selected: on, enabled, visible: true, highlight: false,
    reason: enabled ? null : '对方未共享控制权限', binding: {siid: 2, piid: 1},
    action: on ? 'off' : 'on', cardType: 0,
  } as HomeCardEntry;
  const card = deviceCardView({
    size: 'medium' as CardSize, device, shortcut, pending: false,
    artwork: deviceArtwork(device), caption, badge: sharedCard ? '共享' : undefined,
    selected: false, open: () => {}, activate: () => {},
  });
  if (sharedCard) card.dataset.shared = 'true';
  ids.push(device.did);
  grid.append(card);
};

for (const item of mine) add(item.device, item.on, item.enabled, `${item.device.roomName} · ${item.on === null ? '在线' : item.on ? '正在工作' : '已关闭'}`, false);
for (const item of shared) add(item.device, item.on, item.enabled, item.caption, true);
sizeDeviceGrid(grid, ids);
