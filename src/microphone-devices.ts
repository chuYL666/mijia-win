/**
 * Microphone selection for camera talk-back.
 *
 * A Windows laptop usually exposes several inputs: the built-in array, a webcam
 * microphone on top of the screen, HDMI capture and sometimes a virtual cable.
 * The system default is whatever the user last picked in Windows, which is often
 * a webcam half a metre away, so talk-back sounded thin and distant. We pick the
 * built-in array when one exists, and the settings page can pin any device.
 */
const STORAGE_KEY='mijia.desktop.microphone';

export interface MicrophoneChoice{deviceId:string;label:string;builtin:boolean;}

/** Inputs that never carry the user's voice: mixers, loopbacks, virtual cables. */
const VIRTUAL=/立体声混音|stereo\s*mix|what\s*u\s*hear|虚拟|virtual|vb-audio|voicemeeter|cable\s*(output|input)|loopback|混音|线路输入|line\s*in|monitor\s*of/i;
/** Names used by the microphones that sit inside the laptop chassis. */
const BUILTIN=/麦克风阵列|阵列麦克风|microphone\s*array|内置|internal|built-?in|realtek|smart\s*sound|conexant|synaptics|cirrus|es8\d{3}|amd\s*audio/i;
/** Windows aliases that mirror another device instead of naming one. */
const PSEUDO=new Set(['default','communications']);

function labelOf(device:MediaDeviceInfo,index:number):string{
 return device.label?.trim()||`麦克风 ${index+1}`;
}

/**
 * Sorts capture devices by how likely they are to be the laptop microphone.
 * Built-in arrays first, virtual cables last, stable for equal scores.
 */
export function rankMicrophones(devices:readonly MediaDeviceInfo[]):MicrophoneChoice[]{
 const inputs=devices.filter(device=>device.kind==='audioinput');
 const scored=inputs.map((device,index)=>{
  const label=device.label??'',virtual=VIRTUAL.test(label);
  let score=0;
  if(virtual)score-=4;
  if(BUILTIN.test(label))score+=3;
  if(label)score+=1;
  if(PSEUDO.has(device.deviceId))score-=1;
  return{device,index,score,choice:{deviceId:device.deviceId,label:labelOf(device,index),builtin:!virtual&&BUILTIN.test(label)}};
 });
 scored.sort((a,b)=>b.score-a.score||a.index-b.index);
 return scored.map(entry=>entry.choice);
}

export function storedMicrophoneId():string{
 try{return localStorage.getItem(STORAGE_KEY)??'';}catch{return '';}
}

export function storeMicrophoneId(deviceId:string):void{
 try{if(deviceId)localStorage.setItem(STORAGE_KEY,deviceId);else localStorage.removeItem(STORAGE_KEY);}catch{}
}

/** Every capture device, best candidate first. Labels stay empty until the app may use the microphone. */
export async function microphoneChoices():Promise<MicrophoneChoice[]>{
 try{
  if(!navigator.mediaDevices?.enumerateDevices)return[];
  return rankMicrophones(await navigator.mediaDevices.enumerateDevices());
 }catch{return[];}
}

/** The device id to open, or '' to let Windows decide. */
export async function resolveMicrophoneId():Promise<string>{
 const stored=storedMicrophoneId(),choices=await microphoneChoices();
 if(stored){
  if(choices.some(choice=>choice.deviceId===stored))return stored;
  // The pinned device is gone: forget it so the next call is not pinned again.
  storeMicrophoneId('');
 }
 return choices[0]?.deviceId??'';
}
