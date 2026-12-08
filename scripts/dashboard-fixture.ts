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

const waterDays = [2.7, 1.5, 1.5, 0, 5.9, 1.2, 1.8, 4.5, 3.7, 0.8, 0, 8.5, 1.5, 2.5];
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
        today: 129.5,
        month: 2099.3,
        days: waterDays.map((value, index) => ({ at: now - (13 - index) * day, value })),
        devices: [
          { did: '1', name: '出租屋净水器 2 1200G', model: 'xiaomi.waterpuri.lx41', today: 2.5, month: 23.3 },
          { did: '2', name: '老家净水器1200G Pro', model: 'xiaomi.waterpuri.lx20', today: 127.0, month: 2076.0 },
        ],
      },
    },
    { onRefresh: () => {} },
  ),
);

// ?open=1 时自动展开用水设备明细，方便截图确认。
if (location.search.includes('open=1')) {
  setTimeout(() => {
    document
      .querySelector<HTMLButtonElement>('[data-focus-key="dashboard-water-toggle"]')
      ?.click();
  }, 300);
}
