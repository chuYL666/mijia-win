// 分屏菜单档位预览：只渲染真实的 monitorSplitMenu，确认菜单是否列全 1~36 路。
import '../src/style.css';
import '../src/ui/dropdown.css';
import '../src/ui/monitor-wall.css';
import { monitorSplitMenu } from '../src/ui/camera-control-view';
import { monitorPresetChoices } from '../src/monitor-layout';

const wall = document.querySelector<HTMLElement>('#fixture')!;
const menu = monitorSplitMenu(
  9,
  monitorPresetChoices(5),
  () => false,
  () => {},
  () => {},
  { label: '选择摄像头（5/5）', open: () => {} },
  { label: '退出全屏', run: () => {} },
);
menu.style.position = 'fixed';
menu.style.left = '12px';
menu.style.top = '12px';
wall.append(menu);

const count = menu.querySelectorAll('.dropdown-item').length;
const labels = [...menu.querySelectorAll('.dropdown-item')].map((item) => item.textContent?.trim());
const report = document.createElement('div');
report.id = 'fixture-report';
report.textContent = `${count} 项：${labels.join(' / ')}`;
report.style.cssText = 'position:fixed;left:12px;bottom:8px;color:#9aa0a8;font:12px/1.4 sans-serif';
document.body.append(report);
