import type {AppUpdateStatus} from './application-settings';
export function updateCheckMessage(status:AppUpdateStatus):string|undefined{
 if(status.state==='current')return '当前已是最新版本。';
 if(status.state==='available'&&status.latestVersion)return `发现新版本 v${status.latestVersion.replace(/^v/,'')}，可以更新。`;
 if(status.state==='error')return '检查更新失败，请重试。';
}
/** 1.4 MB/s、860 KB/s：下载速度对用户取一位小数就够了。 */
export function formatTransferSpeed(bytes:number|null|undefined):string|undefined{
 if(!bytes||bytes<=0)return undefined;
 return bytes>=1048576?`${(bytes/1048576).toFixed(1)} MB/s`:`${Math.max(1,Math.round(bytes/1024))} KB/s`;
}
/** 下载源与实时速度，配合已下载字节数显示在更新弹窗和设置页。 */
export function updateTransferText(status:AppUpdateStatus):string{
 const parts:string[]=[];
 if(status.source)parts.push(`来源：${status.source}`);
 const speed=formatTransferSpeed(status.speed);if(speed)parts.push(speed);
 if(status.downloadedBytes>0){
  const done=(status.downloadedBytes/1048576).toFixed(1);
  parts.push(status.totalBytes?`${done} / ${(status.totalBytes/1048576).toFixed(1)} MB`:`${done} MB`);
 }
 return parts.join(' · ');
}
