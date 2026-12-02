import type {CareEvent} from '../camera-care';
import type {DeviceContext} from '../types';
import {button,element} from './dom';

/** Mobile Mi Home shows the newest events as a short row of 9-second clips right
 * under the live picture. This is that row: thumbnail, clip length, event kind
 * and clock time. Tapping a card plays that clip in the main player; the header
 * arrow opens the full event browser. */
export class CameraCareStrip {
  readonly root=element('section','camera-care-strip');
  private list=element('div','camera-care-strip-row');
  private empty=element('p','camera-care-strip-empty','今天还没有事件记录');
  private head=element('header','camera-care-strip-head');
  private epoch=0;private thumbnails=new Map<string,string>();private requested=new Set<string>();
  private context?:DeviceContext;private date='';private events:CareEvent[]=[];private active='';private playing=false;
  constructor(private play:(event:CareEvent)=>void,private openAll:()=>void,
   private thumbnail:(context:DeviceContext,date:string,id:string)=>Promise<string>){
    const more=button('','camera-care-strip-more',()=>this.openAll());
    more.setAttribute('aria-label','查看全部事件');
    more.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    this.head.append(element('h3','camera-care-strip-title','看家助手'),more);
    this.root.append(this.head,this.list,this.empty);
    this.root.hidden=true;
  }
  clear():void{++this.epoch;this.context=undefined;this.events=[];this.thumbnails.clear();this.requested.clear();this.active='';this.playing=false;this.list.replaceChildren();this.root.hidden=true;}
  setVisible(visible:boolean):void{this.root.hidden=!visible||!this.events.length;}
  /** Newest `limit` events; the strip is a preview, never the full day. */
  update(context:DeviceContext,date:string,events:CareEvent[],limit=3,visible=true):void{
    ++this.epoch;this.context={...context};this.date=date;this.events=events.slice(0,limit);
    this.list.replaceChildren();this.root.hidden=!visible||!this.events.length;
    for(const event of this.events)this.list.append(this.card(event));
    for(const event of this.events)this.loadThumbnail(event);
  }
  private card(event:CareEvent):HTMLButtonElement {
    const image=element('img');image.alt='';image.decoding='async';
    const cached=this.thumbnails.get(event.id);if(cached)image.src=cached;
    const seconds=Math.max(0,Math.round(event.duration));
    const duration=`${String(Math.floor(seconds/60)).padStart(2,'0')}:${String(seconds%60).padStart(2,'0')}`;
    const thumb=element('span','camera-care-card-thumb',image,element('span','camera-care-card-duration',duration));
    const clock=new Date(event.time*1000).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hour12:false});
    const row=button('','camera-care-card',()=>{if(event.playbackAvailable)this.play(event);});
    row.dataset.careEvent=event.id;row.disabled=!event.playbackAvailable;
    row.setAttribute('aria-label',`${event.kind} ${clock}，${duration}`);
    row.append(thumb,element('strong','camera-care-card-kind',event.kind),element('span','camera-care-card-time',clock));
    return row;
  }
  private loadThumbnail(event:CareEvent):void {
    if(!event.thumbnailAvailable||this.thumbnails.has(event.id)||this.requested.has(event.id)||!this.context)return;
    this.requested.add(event.id);
    const epoch=this.epoch,context={...this.context},date=this.date;
    void this.thumbnail(context,date,event.id).then(src=>{
      if(epoch!==this.epoch||!src.startsWith('data:image/'))return;
      this.thumbnails.set(event.id,src);
      const image=this.list.querySelector<HTMLImageElement>(`[data-care-event="${event.id}"] img`);
      if(image)image.src=src;
    }).catch(()=>{/* A card without a thumbnail still plays its clip. */});
  }
  /** Marks the clip that the main player is showing. */
  select(id:string,playing:boolean):void{
    if(this.active===id&&this.playing===playing)return;
    this.active=id;this.playing=playing;
    for(const row of this.list.querySelectorAll<HTMLElement>('[data-care-event]')){
      const selected=row.dataset.careEvent===id;
      row.classList.toggle('selected',selected);
      row.setAttribute('aria-pressed',String(selected));
    }
  }
}
