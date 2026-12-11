/**
 * Mouse-wheel zoom + drag-to-pan for a camera picture.
 *
 * The zoom works on a wrapper inserted between the viewport and the video, so a
 * software-decoder canvas (inserted via `video.after(canvas)`) follows the same
 * transform. The viewport keeps `overflow:hidden`, cropping the zoomed picture.
 * Pointer coordinates are always measured against a live getBoundingClientRect,
 * so fullscreen (which changes the viewport size) needs no special handling.
 */
export interface ZoomTransform {scale:number;x:number;y:number}
export const ZOOM_MIN=1;
export const ZOOM_MAX=5;
const WHEEL_FACTOR=0.0018;

export function clampZoom(scale:number):number{
 if(!Number.isFinite(scale))return ZOOM_MIN;
 return Math.min(ZOOM_MAX,Math.max(ZOOM_MIN,scale));
}

/** Keep the content point under the pointer at the same screen spot after a zoom. */
export function zoomAtPoint(t:ZoomTransform,pointerX:number,pointerY:number,nextScale:number):ZoomTransform{
 const scale=clampZoom(nextScale);
 if(scale===ZOOM_MIN)return {scale,x:0,y:0};
 const ratio=scale/t.scale;
 return {scale,x:pointerX-(pointerX-t.x)*ratio,y:pointerY-(pointerY-t.y)*ratio};
}

/** Pan may not pull the picture away from the viewport edge (1x is pinned). */
export function clampPan(t:ZoomTransform,width:number,height:number):ZoomTransform{
 if(t.scale<=ZOOM_MIN||width<=0||height<=0)return {scale:t.scale,x:0,y:0};
 const minX=width*(1-t.scale),minY=height*(1-t.scale);
 return {scale:t.scale,x:Math.min(0,Math.max(minX,t.x)),y:Math.min(0,Math.max(minY,t.y))};
}

function wheelDelta(event:WheelEvent):number{
 if(event.deltaMode===1)return event.deltaY*16;
 if(event.deltaMode===2)return event.deltaY*400;
 return event.deltaY;
}

/** Elements that keep their own scroll/click behaviour even while zoomed. */
const INTERACTIVE='button,input,select,textarea,a,[role=button],[role=menu],[role=slider],.camera-live-actions,.camera-playback-timeline,.camera-live-toolbar,.camera-quality-modal,.camera-quality-panel,.cloud-video-controls,.cloud-video-top,.camera-lens-swap,.camera-replay-pause,.monitor-tile-tools,.monitor-quality-menu,.monitor-tile-notice,.monitor-test-button';

export interface CameraZoom {
 reset():void;
 dispose():void;
 readonly transform:ZoomTransform;
}

export function attachCameraZoom(viewport:HTMLElement,video:HTMLVideoElement):CameraZoom{
 const layer=document.createElement('div');
 layer.className='camera-zoom-layer';
 video.parentNode?.insertBefore(layer,video);
 layer.append(video);
 let transform:ZoomTransform={scale:ZOOM_MIN,x:0,y:0};
 let dragging=false;let pointerId=-1;let startX=0;let startY=0;let originX=0;let originY=0;
 const paint=()=>{
  const {scale,x,y}=transform;
  layer.style.transform=scale===ZOOM_MIN?'':`translate(${x}px,${y}px) scale(${scale})`;
  viewport.classList.toggle('camera-zoom-active',scale>ZOOM_MIN);
  viewport.dataset.cameraZoom=String(scale);
 };
 const reset=()=>{transform={scale:ZOOM_MIN,x:0,y:0};dragging=false;pointerId=-1;viewport.classList.remove('camera-zoom-dragging');paint();};
 const onWheel=(event:WheelEvent)=>{
  if((event.target as Element)?.closest?.(INTERACTIVE))return;
  event.preventDefault();
  const rect=viewport.getBoundingClientRect();
  if(rect.width<=0||rect.height<=0)return;
  const delta=wheelDelta(event);
  if(!delta)return;
  const next=zoomAtPoint(transform,event.clientX-rect.left,event.clientY-rect.top,transform.scale*Math.exp(-delta*WHEEL_FACTOR));
  transform=clampPan(next,rect.width,rect.height);
  paint();
 };
 const onPointerDown=(event:PointerEvent)=>{
  if(transform.scale<=ZOOM_MIN||dragging||event.button!==0)return;
  if((event.target as Element)?.closest?.(INTERACTIVE))return;
  dragging=true;pointerId=event.pointerId;startX=event.clientX;startY=event.clientY;
  originX=transform.x;originY=transform.y;
  viewport.setPointerCapture(pointerId);
  viewport.classList.add('camera-zoom-dragging');
  event.preventDefault();
 };
 const onPointerMove=(event:PointerEvent)=>{
  if(!dragging||event.pointerId!==pointerId)return;
  const rect=viewport.getBoundingClientRect();
  transform=clampPan({scale:transform.scale,x:originX+event.clientX-startX,y:originY+event.clientY-startY},rect.width,rect.height);
  paint();
 };
 const onPointerUp=(event:PointerEvent)=>{
  if(!dragging||event.pointerId!==pointerId)return;
  dragging=false;pointerId=-1;
  viewport.classList.remove('camera-zoom-dragging');
  if(viewport.hasPointerCapture(event.pointerId))viewport.releasePointerCapture(event.pointerId);
 };
 viewport.addEventListener('wheel',onWheel,{passive:false});
 viewport.addEventListener('pointerdown',onPointerDown);
 viewport.addEventListener('pointermove',onPointerMove);
 viewport.addEventListener('pointerup',onPointerUp);
 viewport.addEventListener('pointercancel',onPointerUp);
 paint();
 // Wall tiles reuse one CameraPlayer across stream revisions (they call dispose()
 // then update() on the same instance), so dispose() must only clear the zoom
 // state. Listeners live on the viewport and are released with its DOM.
 return {
  reset,
  dispose:reset,
  get transform(){return transform;},
 };
}
