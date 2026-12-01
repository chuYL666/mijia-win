import {describe,it,expect} from 'vitest';
import profiles from './camera-profiles.json';
import {cameraCardProfile,cloudDoorbellProfile,cameraMediaProfile,cameraCareSupported,cameraLensCount} from './camera-profiles';
import {isCloudDoorbell} from './doorbell';
import {dedicatedPage} from './device-presentation-route';
describe('shared camera storage profiles',()=>{
 it.each(profiles.cloudDoorbells.flatMap(p=>p.models))('%s routes to cloud history without an SD adapter',model=>{
  expect(isCloudDoorbell(model)).toBe(true);expect(dedicatedPage(model)).toBe('doorbell-cloud');expect(cameraCardProfile(model)).toBeUndefined();
 });
 it.each(profiles.sd.flatMap(p=>p.models))('%s keeps its camera route and original card adapter',model=>{
  expect(cameraCardProfile(model)).toBeDefined();expect(isCloudDoorbell(model)).toBe(false);expect(dedicatedPage(model)).not.toBe('doorbell-cloud');
 });
 it('does not classify audio chimes, locks or an unknown brand model as cloud doorbells',()=>{
  for(const model of ['linp.doorbell.g03','linp.doorbell.g04','madv.doorbell.dltxq','loock.lock.fixture','madv.cateye.unverified'])expect(cloudDoorbellProfile(model)).toBeUndefined();
  expect(cloudDoorbellProfile('loock.cateye.v01')?.endpoint).toBe('/common/app/get/cloudlist');
  expect(cloudDoorbellProfile('midr.cateye.sd400')?.freeRetentionDays).toBeNull();
 });
 it('basic profiles give care, default qualities and no guessed private features',()=>{
  const basic=profiles.media.filter(p=>p.models.length>1);
  expect(basic).toHaveLength(1);
  expect(basic[0].models).toHaveLength(profiles.mediaSource.basicProfiles.count);
  expect(basic[0].talk).toBeNull();expect(basic[0].ptz).toBe(false);
  expect(basic[0].qualities.map(q=>[q.id,q.value])).toEqual([['auto',0],['sd',1],['hd',2]]);
  const sdModels=new Set(profiles.sd.flatMap(p=>p.models));
  const doorbellModels=new Set(profiles.cloudDoorbells.flatMap(p=>p.models));
  expect(basic[0].models.filter(m=>sdModels.has(m)||doorbellModels.has(m))).toEqual([]);
  for(const model of basic[0].models){
   expect(cameraMediaProfile(model)).toBeDefined();
   expect(cameraCareSupported(model)).toBe(true);
   expect(cameraLensCount(model)).toBe(1);
   expect(cameraCardProfile(model)).toBeUndefined();
   expect(isCloudDoorbell(model)).toBe(false);
  }
  expect(new Set(basic[0].models).size).toBe(basic[0].models.length);
 });
 it('does not hand private features to an unknown model in an adapted brand',()=>{
  for(const model of ['lumi.camera.aq2','chuangmi.camera.zzz999','xiaomi.camera.notlisted']){
   expect(cameraMediaProfile(model)).toBeUndefined();
   expect(cameraCareSupported(model)).toBe(false);
  }
 });
});
