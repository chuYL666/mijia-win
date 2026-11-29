import {describe,expect,it} from 'vitest';
import {MicrophoneConditioning} from './microphone-conditioning';

const BLOCK=2048;
const RATE=48000;
const TAIL=10;
const tone=(hz:number,amplitude:number)=>(index:number)=>amplitude*Math.sin(2*Math.PI*hz*index/RATE);
const rms=(samples:Float32Array)=>Math.sqrt(samples.reduce((sum,value)=>sum+value*value,0)/samples.length);
const db=(ratio:number)=>20*Math.log10(ratio);

/** Windowed Goertzel amplitude, so filter selectivity can be measured directly. */
function amplitudeAt(samples:Float32Array,hz:number):number{
 const coefficient=2*Math.cos(2*Math.PI*hz/RATE),length=samples.length;
 let first=0,second=0,windowSum=0;
 for(let i=0;i<length;i++){
  const window=.5-.5*Math.cos(2*Math.PI*i/(length-1));
  const value=samples[i]*window;
  windowSum+=window;
  const current=value+coefficient*first-second;
  second=first;first=current;
 }
 const power=first*first+second*second-coefficient*first*second;
 return 2*Math.sqrt(Math.max(0,power))/windowSum;
}

function settle(signal:(index:number)=>number,blocks=40,outputRate=16000):Float32Array{
 const conditioning=new MicrophoneConditioning(outputRate),tail:Float32Array[]=[];
 let index=0;
 for(let block=0;block<blocks;block++){
  const samples=new Float32Array(BLOCK);
  for(let i=0;i<BLOCK;i++)samples[i]=signal(index++);
  conditioning.process(samples,RATE);
  tail.push(samples);
  if(tail.length>TAIL)tail.shift();
 }
 const output=new Float32Array(BLOCK*tail.length);
 tail.forEach((samples,position)=>output.set(samples,position*BLOCK));
 return output;
}

describe('microphone conditioning',()=>{
 it('removes laptop rumble far below the speech band',()=>{
  const samples=settle(index=>.25*Math.sin(2*Math.PI*50*index/RATE)+.25*Math.sin(2*Math.PI*1000*index/RATE));
  const ratio=amplitudeAt(samples,1000)/amplitudeAt(samples,50);
  expect(db(ratio)).toBeGreaterThan(20);
 });
 it('filters frequencies above the opus Nyquist instead of letting them alias',()=>{
  const alias=rms(settle(tone(12000,.5)));
  const speech=rms(settle(tone(2000,.5)));
  expect(db(speech/alias)).toBeGreaterThan(8);
 });
 it('lifts a distant laptop microphone to a level the far end can hear',()=>{
  const quiet=rms(settle(tone(800,.03),60));
  expect(quiet).toBeGreaterThan(.09);
 });
 it('keeps peaks below full scale so G.711 and opus never clip',()=>{
  const loud=settle(tone(800,.95),20);
  expect(Math.max(...Array.from(loud,Math.abs))).toBeLessThanOrEqual(1);
 });
 it('holds room noise down between phrases',()=>{
  const floor=rms(settle(()=>.0005,60));
  expect(floor).toBeLessThan(.0003);
 });
 it('reconfigures cleanly when capture rate changes between sessions',()=>{
  const conditioning=new MicrophoneConditioning(16000);
  conditioning.process(new Float32Array(BLOCK).fill(.1),44100);
  const second=new Float32Array(BLOCK).fill(.1);
  conditioning.process(second,48000);
  expect(Number.isFinite(second[0])).toBe(true);
  conditioning.reset();
  const third=new Float32Array(BLOCK).fill(.1);
  conditioning.process(third,48000);
  expect(Number.isFinite(third[BLOCK-1])).toBe(true);
 });
});
