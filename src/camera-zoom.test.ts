import {describe,expect,it} from 'vitest';
import {ZOOM_MAX,ZOOM_MIN,clampZoom,clampPan,zoomAtPoint} from './camera-zoom';

describe('camera wheel zoom',()=>{
 it('clamps scale into range',()=>{
  expect(clampZoom(0.1)).toBe(ZOOM_MIN);
  expect(clampZoom(99)).toBe(ZOOM_MAX);
  expect(clampZoom(NaN)).toBe(ZOOM_MIN);
  expect(clampZoom(2.5)).toBe(2.5);
 });

 it('zooms around the pointer so the point under it stays put',()=>{
  const t={scale:1,x:0,y:0};
  const next=zoomAtPoint(t,120,80,2);
  // content point (120,80) at 1x must still be at (120,80) at 2x
  expect(next.scale).toBe(2);
  expect(next.x+120*next.scale).toBeCloseTo(120);
  expect(next.y+80*next.scale).toBeCloseTo(80);
 });

 it('keeps the anchor fixed across successive zooms',()=>{
  let t={scale:1,x:0,y:0};
  const px=300,py=200;
  const before=t.x+px*t.scale;
  t=zoomAtPoint(t,px,py,1.5);
  const after=t.x+px*t.scale;
  expect(after).toBeCloseTo(before);
  t=zoomAtPoint(t,px,py,3);
  expect(t.x+px*t.scale).toBeCloseTo(before);
 });

 it('zooming back to 1x resets pan',()=>{
  let t={scale:2,x:-100,y:-50};
  t=zoomAtPoint(t,50,50,0.5);
  expect(t).toEqual({scale:ZOOM_MIN,x:0,y:0});
 });

 it('pan cannot pull the picture off the viewport edge',()=>{
  const w=400,h=300;
  expect(clampPan({scale:2,x:50,y:50},w,h)).toEqual({scale:2,x:0,y:0});
  expect(clampPan({scale:2,x:-1000,y:-1000},w,h)).toEqual({scale:2,x:-400,y:-300});
  const mid=clampPan({scale:2,x:-150,y:-100},w,h);
  expect(mid.x).toBe(-150);expect(mid.y).toBe(-100);
 });

 it('pan is pinned at 1x',()=>{
  expect(clampPan({scale:1,x:-80,y:-40},400,300)).toEqual({scale:1,x:0,y:0});
 });
});
