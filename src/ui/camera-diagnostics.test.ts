import {describe,expect,it} from 'vitest';
import {diagnosticsText} from './camera-diagnostics';

describe('camera diagnostics',()=>{
 it('puts the title before the lines and skips absent errors',()=>{
  const text=diagnosticsText({title:'客厅 · 连接日志',lines:['11-30 10:00:00 worker did=1 authenticated','11-30 10:00:01 worker did=1 stalled']});
  expect(text).toBe('客厅 · 连接日志\n11-30 10:00:00 worker did=1 authenticated\n11-30 10:00:01 worker did=1 stalled');
 });
 it('shows a read error without inventing log lines',()=>{
  const text=diagnosticsText({title:'摄像头',lines:[],error:'读取失败：请在桌面端打开。'});
  expect(text).toContain('摄像头');
  expect(text).toContain('读取失败：请在桌面端打开。');
  expect(text.split('\n').filter(Boolean)).toHaveLength(2);
 });
});
