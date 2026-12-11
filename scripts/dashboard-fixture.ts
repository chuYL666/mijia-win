// 看板视觉预览：用探测到的真实数值渲染，仅用于截图确认，不连云端。
import '../src/style.css';
import '../src/ui/dashboard.css';
import { dashboardSection, type DashboardPoint } from '../src/dashboard';
import type { Device } from '../src/types';

const now = Date.now();
const hour = 3600_000;
const day = 86400_000;

const points: DashboardPoint[] = Array.from({ length: 24 }, (_, index) => {
  const at = now - (23 - index) * 2 * 60_000;
  return { at, temperature: 22 + Math.sin(index / 3) * 1.6, humidity: 46 + Math.cos(index / 4) * 3 };
});

const waterDays = [16.4, 9.1, 10.0, 10.3, 22.0, 16.2, 16.0, 13.1, 26.6, 8.4, 8.6, 22.9, 6.4, 6.9];
const energyDays = [0.4, 0.6, 0.5, 0.9, 0.7, 0.3, 0.5, 0.8, 0.6, 0.4, 0.5, 0.9, 0.7, 0.5];

const device = (did: string, name: string, model: string, roomName: string, online: boolean, specType?: string): Device =>
  ({ did, name, model, roomName, roomId: roomName, online, specType: specType ?? null } as Device);

const devices: Device[] = [
  device('l1', '客厅吸顶灯', 'yeelink.light.ceil30', '客厅', true),
  device('l2', '卧室台灯', 'yeelink.light.lamp4', '卧室', false),
  device('a1', '客厅空调', 'xiaomi.aircondition.mt6', '客厅', true, 'urn:miot-spec-v2:device:air-conditioner:0000A004:xiaomi:mt6:1'),
  device('a2', '卧室空调', 'xiaomi.aircondition.mt5', '卧室', false, 'urn:miot-spec-v2:device:air-conditioner:0000A004:xiaomi:mt5:1'),
  device('p1', '客厅插座', 'chuangmi.plug.212a01', '客厅', true),
  device('p2', '书房插座', 'chuangmi.plug.212a01', '书房', true),
  device('p3', '厨房插座', 'chuangmi.plug.v3', '厨房', false),
  device('p4', '阳台插座', 'chuangmi.plug.v3', '阳台', true),
  device('p5', '出租屋插座', 'chuangmi.plug.v3', '出租屋', false),
  // 没有首页卡片读数的在线设备：以前右侧只写「在线」，现在同样给开关。
  device('p6', '吊扇', 'cuco.fan.fs1', '出租屋卧室', true),
  // 别人单台共享给我的插座：副标题显示施主昵称，和自家设备一起统计、一起排序。
  device('s1', '散热风扇', 'cuco.plug.cp1', '阿刺', true),
  // 共享摄像头：没有开关通道，deviceStates 里没有 source；仍要在名字后显示「共享」标签。
  device('s2', '楼梯外', 'chuanqmi.camera.ipc021', '杜杰', true),
];

const states: Record<string, { on: boolean | null; pending?: boolean; readOnly?: boolean; source?: string; power?: string }> = {
  // 在线且开着 = 正在工作（绿色圆点）；在线但关着 = 在线（蓝色）；离线排最后（灰色）。
  l1: { on: true }, l2: { on: true },
  a1: { on: true }, a2: { on: true },
  // 带计量能力的插座在清单里带上实时功率。
  p1: { on: true, power: '12.3W' }, p2: { on: true, power: '56W' },
  p3: { on: true }, p4: { on: false }, p5: { on: false },
  // on=null 的在线设备照样显示开关（默认关闭），不再退化成一行「在线」。
  p6: { on: null },
  // 别人单台共享的插座：清单里同样有开关，来源写施主昵称。
  s1: { on: true, source: '阿莉' },
};

// 摄像头没有开关，在线就是工作中；放一个离线的，确认概览不会把它算进去。
const monitors: Device[] = [
  device('m1', '客厅摄像头', 'chuangmi.camera.069a01', '客厅', true),
  device('m2', '门口摄像头', 'chuangmi.camera.049a01', '玄关', true),
  device('m3', '车库摄像头', 'chuangmi.camera.051a01', '车库', false),
];

const root = document.getElementById('app')!;
const draw = () =>
  root.replaceChildren(
    dashboardSection(
      {
        points,
        devices,
        monitors,
        deviceStates: states,
        sharedIds: new Set(['s1', 's2']),
        climate: { device: '桌面温湿度计', manual: false },
        energy: {
          today: 0.52,
          month: 8.61,
          days: energyDays.map((value, index) => ({ at: now - (13 - index) * day, value })),
          devices: [
            { did: 'a', name: '客厅插座', model: 'chuangmi.plug.212a01', today: 0.31 },
            { did: 'b', name: '书房插座', model: 'chuangmi.plug.212a01', today: 0.14 },
            { did: 'c', name: '空调伴侣', model: 'lumi.acpartner.mcn02', today: 0.07 },
          ],
        },
        water: {
          today: 6.9,
          month: 108.9,
          days: waterDays.map((value, index) => ({ at: now - (13 - index) * day, value })),
          devices: [
            { did: '1', name: '出租屋净水器 2 1200G', model: 'xiaomi.waterpuri.lx41', today: 2.5, month: 23.3 },
            { did: '2', name: '老家净水器1200G Pro', model: 'xiaomi.waterpuri.lx20', today: 4.4, month: 85.6 },
          ],
        },
      },
      {
        account: 'fixture',
        homeId: 'home',
        onRefresh: () => {},
        onToggleDevice: (did, on) => {
          states[did] = { ...states[did], on };
          draw();
          // 重画后弹层会关掉，截图脚本会重新点开分类。
        },
      },
    ),
  );
draw();

// ?cards=1 时自动展开「卡片」开关菜单，方便截图确认样式。
if (location.search.includes('cards=1')) {
  setTimeout(() => document.querySelector<HTMLButtonElement>('.dashboard-cards')?.click(), 300);
}

// ?open=1 时自动展开用电与用水明细，方便截图确认字号。
if (location.search.includes('open=1')) {
  setTimeout(() => {
    for (const toggle of document.querySelectorAll<HTMLButtonElement>('.dashboard-energy-toggle')) toggle.click();
  }, 300);
}

// ?tip=空调 时把概览数字的悬停提示直接显出来，方便截图确认气泡样式。
// 截图工具不一定会跑定时器，所以同步触发。
const tip = new URLSearchParams(location.search).get('tip');
if (tip) {
  // 无头截图会停在动画首帧（opacity:0），截图时关掉入场动画。
  const style = document.createElement('style');
  style.textContent = '.dashboard-chip-tip{animation:none!important}';
  document.head.append(style);
  for (const chip of document.querySelectorAll<HTMLElement>('.dashboard-chip')) {
    if (chip.querySelector('.dashboard-chip-label')?.textContent === tip) {
      chip.dispatchEvent(new PointerEvent('pointerenter'));
    }
  }
}

// ?sheet=灯光 自动点开分类清单，确认设备开关与在线优先排序。
const sheet = new URLSearchParams(location.search).get('sheet');
if (sheet) {
  setTimeout(() => {
    for (const chip of document.querySelectorAll<HTMLButtonElement>('.dashboard-chip')) {
      if (chip.querySelector('.dashboard-chip-label')?.textContent === sheet) chip.click();
    }
  }, 300);
}
