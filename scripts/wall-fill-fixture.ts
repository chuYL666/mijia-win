// 分屏铺满验证：18/27 路在 16:9 屏上是否从左上角铺满、格子是否贴 16:9。
// ?preset=18&cams=16
import '../src/style.css';
import '../src/ui/monitor-wall.css';
import { sizeMonitorGrid } from '../src/ui/camera-control-view';
import { monitorPresetGrid, type MonitorPreset } from '../src/monitor-layout';

const params = new URLSearchParams(location.search);
const preset = Number(params.get('preset') ?? '18') as MonitorPreset;
const cams = Number(params.get('cams') ?? '6');

const wall = document.querySelector<HTMLElement>('#fixture')!;
const grid = wall.querySelector<HTMLElement>('.monitor-grid')!;
const { columns, rows } = monitorPresetGrid(preset);

for (let i = 0; i < columns * rows; i += 1) {
  const tile = document.createElement('div');
  tile.className = 'monitor-tile';
  tile.style.gridColumn = String((i % columns) + 1);
  tile.style.gridRow = String(Math.floor(i / columns) + 1);
  if (i < cams) {
    // 用 16:9 的 <img> 模拟摄像头画面，object-fit 跟真实 .monitor-tile video 一致
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360">
      <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#7fd1c0"/><stop offset="${30 + i * 3}%" stop-color="#3f7f9c"/><stop offset="1" stop-color="#3a4a63"/>
      </linearGradient></defs>
      <rect width="640" height="360" fill="url(#g)"/>
      <rect x="2" y="2" width="636" height="356" fill="none" stroke="#ffffff55" stroke-width="4"/>
      <text x="320" y="196" font-family="sans-serif" font-size="42" font-weight="600" fill="#0d1117" text-anchor="middle">CAM ${i + 1}</text>
    </svg>`;
    const frame = document.createElement('img');
    frame.src = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
    frame.alt = '';
    frame.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover';
    tile.append(frame);
  } else {
    const blank = document.createElement('div');
    blank.className = 'monitor-blank';
    blank.style.cssText = 'position:absolute;inset:0';
    tile.append(blank);
  }
  grid.append(tile);
}

sizeMonitorGrid(wall, grid, preset, cams);

const report = document.createElement('div');
report.id = 'fixture-report';
report.textContent = `${preset}路 ${columns}x${rows} cams=${cams}`;
report.style.cssText = 'position:fixed;left:8px;bottom:4px;color:#666;font:11px/1.2 sans-serif';
document.body.append(report);
