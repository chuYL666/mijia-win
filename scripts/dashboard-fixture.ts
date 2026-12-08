// 看板视觉预览：用探测到的真实数值渲染，仅用于截图确认，不连云端。
import '../src/style.css';
import '../src/ui/dashboard.css';
import { dashboardSection, type DashboardPoint } from '../src/dashboard';

const now = Date.now();
const hour = 3600_000;
const day = 86400_000;

const points: DashboardPoint[] = Array.from({ length: 24 }, (_, index) => {
  const at = now - (23 - index) * 2 * 60_000;
  return { at, temperature: 22 + Math.sin(index / 3) * 1.6, humidity: 46 + Math.cos(index / 4) * 3 };
});

const waterDays = [16.4, 9.1, 10.0, 10.3, 22.0, 16.2, 16.0, 13.1, 26.6, 8.4, 8.6, 22.9, 6.4, 6.9];
const energyDays = [0.4, 0.6, 0.5, 0.9, 0.7, 0.3, 0.5, 0.8, 0.6, 0.4, 0.5, 0.9, 0.7, 0.5];

const root = document.getElementById('app')!;
root.append(
  dashboardSection(
    {
      points,
      devices: [],
      monitors: [],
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
    { account: 'fixture', homeId: 'home', onRefresh: () => {} },
  ),
);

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
