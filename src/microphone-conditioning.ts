/**
 * Speech conditioning for laptop microphones used by camera talk-back.
 *
 * Browser noise suppression is tuned for headsets: on a built-in microphone it
 * removes the low-level parts of speech, clips word endings and leaves a thin,
 * warbling voice. Auto gain control then pumps the fan noise up between phrases.
 * We therefore capture the raw signal and shape it ourselves:
 *
 *   rumble removal -> presence lift -> anti-alias low pass -> level control
 *
 * Every stage keeps state across blocks so block boundaries stay click free.
 */
const TWO_PI=Math.PI*2;
const RUMBLE_HZ=100;
const PRESENCE_HZ=2600;
const PRESENCE_DB=4;
const TARGET_RMS=.16;
// ~-48 dBFS: low enough that a quiet laptop microphone is still treated as
// speech, because losing the start of a word is worse than passing some hiss.
const SPEECH_FLOOR=.004;
const MAX_MAKEUP=6;
const MIN_MAKEUP=.7;
const CLOSED_GATE=.3;

/** RBJ biquad. Butterworth sections are cascaded for steeper slopes. */
class Biquad{
 private b0=1;private b1=0;private b2=0;private a1=0;private a2=0;
 private x1=0;private x2=0;private y1=0;private y2=0;
 peak(rate:number,frequency:number,q:number,gainDb:number):void{
  const w=TWO_PI*frequency/rate,cos=Math.cos(w),alpha=Math.sin(w)/(2*q),a=Math.pow(10,gainDb/40);
  this.set(1+alpha*a,-2*cos,1-alpha*a,1+alpha/a,-2*cos,1-alpha/a);
 }
 lowPass(rate:number,frequency:number,q:number):void{
  const w=TWO_PI*frequency/rate,cos=Math.cos(w),alpha=Math.sin(w)/(2*q),k=(1-cos)/2;
  this.set(k,1-cos,k,1+alpha,-2*cos,1-alpha);
 }
 highPass(rate:number,frequency:number,q:number):void{
  const w=TWO_PI*frequency/rate,cos=Math.cos(w),alpha=Math.sin(w)/(2*q),k=(1+cos)/2;
  this.set(k,-(1+cos),k,1+alpha,-2*cos,1-alpha);
 }
 private set(b0:number,b1:number,b2:number,a0:number,a1:number,a2:number):void{
  this.b0=b0/a0;this.b1=b1/a0;this.b2=b2/a0;this.a1=a1/a0;this.a2=a2/a0;
 }
 reset():void{this.x1=this.x2=this.y1=this.y2=0;}
 run(input:number):number{
  const output=this.b0*input+this.b1*this.x1+this.b2*this.x2-this.a1*this.y1-this.a2*this.y2;
  this.x2=this.x1;this.x1=input;this.y2=this.y1;this.y1=output;
  return output;
 }
}

export class MicrophoneConditioning{
 private readonly rumble=[new Biquad(),new Biquad()];
 private readonly presence=new Biquad();
 private readonly alias=[new Biquad(),new Biquad(),new Biquad()];
 private rate=0;private level=0;private gate=CLOSED_GATE;private applied=1;
 constructor(private readonly outputRate:number){}
 /** Clears filter memory and level history, e.g. when a new talk session starts. */
 reset():void{
  [...this.rumble,...this.alias].forEach(section=>section.reset());
  this.presence.reset();
  this.level=0;this.gate=CLOSED_GATE;this.applied=1;
 }
 private configure(rate:number):void{
  this.rate=rate;
  // Office fans and desk knocks sit near the corner; 4th order keeps them well
  // clear of the speech band that the camera speaker has to reproduce.
  this.rumble[0].highPass(rate,RUMBLE_HZ,.5412);
  this.rumble[1].highPass(rate,RUMBLE_HZ,1.3066);
  this.presence.peak(rate,PRESENCE_HZ,.9,PRESENCE_DB);
  // Keep everything above the destination Nyquist out of the resampler. Opus is
  // encoded at 8 or 16 kHz here, and linear interpolation would otherwise fold
  // that energy back into the speech band as harsh aliasing.
  const cutoff=Math.min(7400,this.outputRate*.42);
  const [first,second,third]=this.alias;
  first.lowPass(rate,cutoff,.5176);
  second.lowPass(rate,cutoff,.7071);
  third.lowPass(rate,cutoff,1.9319);
 }
 /** Filters in place and applies the level control for this block. */
 process(input:Float32Array,rate:number):void{
  if(!input.length)return;
  if(rate!==this.rate){this.configure(rate);this.reset();}
  let square=0;
  for(let i=0;i<input.length;i++){
   let sample=this.rumble[1].run(this.rumble[0].run(input[i]));
   sample=this.presence.run(sample);
   sample=this.alias[2].run(this.alias[1].run(this.alias[0].run(sample)));
   input[i]=sample;
   square+=sample*sample;
  }
  const rms=Math.sqrt(square/input.length);
  // Track the speech level slowly so a single loud word cannot duck the rest of
  // the sentence, while silence never drags the reference down to the noise floor.
  if(rms>=SPEECH_FLOOR)this.level=this.level===0?rms:this.level+(rms-this.level)*(rms>this.level?.08:.004);
  const makeup=this.level>0?Math.min(MAX_MAKEUP,Math.max(MIN_MAKEUP,TARGET_RMS/this.level)):1;
  const gateTarget=rms>=SPEECH_FLOOR?1:CLOSED_GATE;
  // Open immediately so the first syllable is never swallowed, close gently so
  // the end of a word is not chopped.
  this.gate+=(gateTarget-this.gate)*(gateTarget>this.gate?1:.12);
  const target=makeup*this.gate;
  const start=this.applied,step=(target-start)/input.length;
  for(let i=0;i<input.length;i++){
   const gain=start+step*(i+1);
   let sample=input[i]*gain;
   const magnitude=Math.abs(sample);
   // Soft knee: keeps the level loud without the hard clipping G.711 would add.
   if(magnitude>.85)sample=(sample<0?-1:1)*(.85+.15*Math.tanh((magnitude-.85)/.15));
   input[i]=sample;
  }
  this.applied=target;
 }
}
