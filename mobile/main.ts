// 安卓九宫格监控：登录 → 选家庭 → 九路实时预览。
// 数据流：前端定时拉取 Rust 会话里的 MPEG-TS 分片，喂给 mpegts.js 走 MSE 播放。
// @ts-nocheck
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import mpegts from 'mpegts.js';
import { encodePcma } from '../src/camera-pcma';
import { CameraMicrophoneFrames } from '../src/camera-microphone-frames';
import { MicrophoneConditioning } from '../src/microphone-conditioning';
import { isAir, isLight, isPlug, isCurtain, overviewCounts } from '../src/device-categories';
import { deviceChoiceLabel, devicePropertyLabel, deviceServiceLabel, deviceUnit } from '../src/device-labels';
import { monitorPresets, monitorPresetGrid } from '../src/monitor-layout';

declare const __APP_VERSION__: string;

const POLL_INTERVAL = 120;
/// 后端解码进程池一屏上限 25 路（camera_decode::MAX_WORKERS / MAX_PAGE_CAMERAS），
/// 档位可以选到 36 格排布，但实际接入的设备不超过 25 路。
const MAX_PAGE = 25;
const APP_VERSION = __APP_VERSION__;
// HEVC 走哪条路由 WebView 自己的 MSE 能力决定，不能写死：
// 新版 WebView（如 157）自带 HEVC 硬解，用它自己的 MSE 就能出图（0.4.4 走的就是这条路）；
// Android 11 的 WebView 92 不支持 HEVC MSE，才切到原生 ExoPlayer 层。
// 之前写死走原生，在新版 WebView 上格子会进 live 但原生层没起来，结果全黑。
const nativeHevc = !(() => {
  try {
    return typeof MediaSource !== 'undefined'
      && MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"');
  } catch {
    return false;
  }
})();

mpegts.LoggingControl.applyConfig({
  enableAll: false,
  enableDebug: false,
  enableInfo: false,
  enableWarn: false,
  enableError: false,
});

const el = (id) => document.getElementById(id);
const screens = {
  boot: el('boot'),
  login: el('login'),
  wall: el('wall'),
  dash: el('dash'),
  empty: el('empty'),
};

function show(name) {
  for (const key of Object.keys(screens)) {
    screens[key].classList.toggle('hidden', key !== name);
  }
  // 登录页/空态不显示主导航，只有进入监控或看板后才出现。
  const tabs = el('tabs');
  if (tabs) tabs.classList.toggle('hidden', name !== 'wall' && name !== 'dash');
  const wallTab = el('tab-wall');
  const dashTab = el('tab-dash');
  if (wallTab) wallTab.classList.toggle('is-active', name === 'wall');
  if (dashTab) dashTab.classList.toggle('is-active', name === 'dash');
}

// 监控墙分屏档位：4 / 9 / 16 / 25 / 36，排布与桌面端一致。
const PRESET_KEY = 'mijia.wall-preset.mobile';
function readPreset() {
  const value = Number(localStorage.getItem(PRESET_KEY));
  return monitorPresets.includes(value) ? value : 9;
}
let wallPreset = readPreset();
function setWallPreset(preset) {
  wallPreset = preset;
  try { localStorage.setItem(PRESET_KEY, String(preset)); } catch { /* 存储不可用时仅当次生效 */ }
}

// 安卓强制 edge-to-edge，WebView 里 env(safe-area-inset-*) 恒为 0，
// 由 MainActivity 把系统栏高度注入成 window.__miHomeInsets。页面可能比原生
// 回调更晚就绪，所以这里轮询一段时间，拿到就落到 CSS 变量上。
function applyInsets() {
  const insets = window.__miHomeInsets;
  if (!insets || typeof insets.top !== 'number') return false;
  const root = document.documentElement;
  root.style.setProperty('--inset-top', `${insets.top}px`);
  root.style.setProperty('--inset-bottom', `${insets.bottom || 0}px`);
  return true;
}

function watchInsets() {
  if (applyInsets()) return;
  let tries = 0;
  const timer = setInterval(() => {
    tries += 1;
    if (applyInsets() || tries >= 12) clearInterval(timer);
  }, 400);
}

watchInsets();

// 当前家庭 id：监控页与看板页共用一份，切页不丢选择。
let currentHomeId = '';

// 只用于把底层失败原因暴露出来，正常路径不打扰。
function flash(text) {
  const node = el('notice');
  if (!node) return;
  node.textContent = text;
  node.classList.remove('hidden');
  window.setTimeout(() => {
    if (node.textContent === text) node.classList.add('hidden');
  }, 4000);
}

function base64ToBuffer(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

// 小米摄像头实时音频有 A-law / μ-law / PCM16 三种，按事件里的 codec 分别解码。
const ALAW = (() => {
  const table = new Float32Array(256);
  for (let i = 0; i < 256; i += 1) {
    const value = i ^ 0x55;
    let sample = (value & 0x0f) << 4;
    const segment = (value & 0x70) >> 4;
    if (segment === 0) sample += 8;
    else if (segment === 1) sample += 0x108;
    else {
      sample += 0x108;
      sample <<= segment - 1;
    }
    table[i] = (value & 0x80 ? sample : -sample) / 32768;
  }
  return table;
})();

const ULAW = (() => {
  const table = new Float32Array(256);
  for (let i = 0; i < 256; i += 1) {
    const value = ~i & 0xff;
    let sample = ((value & 0x0f) << 3) + 0x84;
    sample <<= (value & 0x70) >> 4;
    const linear = value & 0x80 ? 0x84 - sample : sample - 0x84;
    table[i] = linear / 32768;
  }
  return table;
})();

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

// 后端给的是 pcm / pcmu / pcma / opus，固件差异偶尔会带大小写或别名。
function normalizeCodec(codec) {
  const name = String(codec || '').toLowerCase();
  if (name === 'pcma' || name === 'alaw' || name === 'g711a' || name === 'g711_alaw') return 'pcma';
  if (name === 'pcmu' || name === 'ulaw' || name === 'g711u' || name === 'g711_ulaw') return 'pcmu';
  if (name === 'pcm' || name === 'pcm16' || name === 'pcm_s16le' || name === 's16le') return 'pcm';
  if (name === 'opus') return 'opus';
  return name;
}

function decodeAudio(codec, bytes) {
  if (codec === 'pcmu') {
    const pcm = new Float32Array(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) pcm[i] = ULAW[bytes[i]];
    return pcm;
  }
  if (codec === 'pcma') {
    const pcm = new Float32Array(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) pcm[i] = ALAW[bytes[i]];
    return pcm;
  }
  if (codec === 'pcm') {
    const count = Math.floor(bytes.length / 2);
    if (!count) return undefined;
    const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
    const pcm = new Float32Array(count);
    for (let i = 0; i < count; i += 1) pcm[i] = view.getInt16(i * 2, true) / 32768;
    return pcm;
  }
  return undefined;
}

class Tile {
  constructor(device, lens) {
    this.device = device;
    this.lens = lens || 0;
    this.nativeId = `${device.did}:${this.lens}`;
    this.queue = [];
    this.push = undefined;
    this.live = false;
    this.destroyed = false;
    this.audioMuted = false;
    this.echoMuted = false;
    this.audioCtx = null;
    this.audioGain = null;
    this.audioNext = 0;
    this.audioCodec = undefined;
    this.audioRate = 0;
    this.audioPackets = 0;
    this.audioLevel = 0;
    this.opusDecoder = null;
    this.opusTs = 0;
    this.opusBroken = false;
    this.qualities = [];
    this.currentQualityId = undefined;
    this.talking = false;
    this.ptzSupported = false;
    this.playbackSupported = false;
    this.talkFormat = undefined;
    this.playbackMode = false;
    this.fullNode = undefined;
    this.playbackRebuildTimer = 0;
    this.waitingKeyframe = true;
    // 一路摄像头反复断流时，限制播放器重建次数；超过预算就停在黑屏 + 重试，
    // 避免无休止创建 MSE 解码器把 WebView 拖崩。
    this.rebuildTimes = [];
    this.feedSuspended = false;
    this.manualRetryHook = undefined;
    this.retrying = false;
    this.pendingRebuild = false;
    this.pendingSince = 0;
    // Android 11 自带 WebView 92 对“还没挂到 DOM 就创建 MSE”很敏感：
    // 播放器在锅里的 video 节点上 load() 后可能永远不进入 playing，界面状态
    // 却是 live，用户看到的就是全黑。播放器统一延迟到格子挂进页面后再创建。
    this.player = undefined;
    this.codecName = '';
    this.frameCount = 0;
    this.mediaError = '';
    this.playError = '';
    this.playPending = false;
    this.suspendedByError = false;
    this.nativeVisible = false;

    const root = document.createElement('div');
    root.className = 'tile';
    const bar = document.createElement('div');
    bar.className = 'bar';
    const label = document.createElement('div');
    label.className = 'label';
    const name = device.name || device.did;
    label.textContent = this.lens ? `${name} · 副摄` : name;
    const state = document.createElement('div');
    state.className = 'state';
    const stateText = document.createElement('span');
    stateText.className = 'state-text';
    stateText.textContent = '等待连接';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'retry hidden';
    retry.textContent = '重试';
    retry.addEventListener('click', (event) => {
      event.stopPropagation();
      this.requestRetry();
    });
    state.append(stateText, retry);
    const video = this.makeVideoElement();
    const sound = document.createElement('button');
    sound.className = 'tool sound';
    sound.type = 'button';
    sound.setAttribute('aria-label', '打开声音');
    sound.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.2L12 5.8v12.4L7.2 14.5H4z"/><path d="M15.6 9.2a4 4 0 0 1 0 5.6"/></svg>';
    sound.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.toggleAudio();
    });
    const vu = document.createElement('span');
    vu.className = 'vu hidden';
    const vuTrack = document.createElement('span');
    vuTrack.className = 'track';
    const vuBar = document.createElement('i');
    vuTrack.append(vuBar);
    const vuText = document.createElement('b');
    vu.append(vuTrack, vuText);
    const hd = document.createElement('button');
    hd.className = 'tool hd';
    hd.type = 'button';
    hd.textContent = 'HD';
    hd.addEventListener('click', (event) => {
      event.stopPropagation();
      this.cycleQuality();
    });
    const mic = document.createElement('button');
    mic.className = 'tool mic';
    mic.type = 'button';
    mic.setAttribute('aria-label', '对讲');
    mic.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M6 11.5a6 6 0 0 0 12 0M12 17.5V21"/></svg>';
    mic.addEventListener('click', (event) => {
      event.stopPropagation();
      this.toggleTalk();
    });
    // 顶部栏只留摄像头名称；画质、声音、对讲下移到底部操作区，避免顶部拥挤和误触。
    bar.append(label);
    this.vuNode = vu;
    this.vuText = vuText;
    this.vuBar = vuBar;
    const pad = document.createElement('div');
    pad.className = 'pad hidden';
    const moves = [
      ['up', '↑', 'up'],
      ['left', '←', 'left'],
      ['right', '→', 'right'],
      ['down', '↓', 'down'],
    ];
    for (const [name, glyph] of moves) {
      const key = document.createElement('button');
      key.className = `key ${name}`;
      key.type = 'button';
      key.textContent = glyph;
      key.addEventListener('click', (event) => {
        event.stopPropagation();
        if (this.ptzHook) this.ptzHook(name);
      });
      pad.append(key);
    }
    this.padNode = pad;
    const acts = document.createElement('div');
    acts.className = 'acts hidden';
    const rec = document.createElement('button');
    rec.type = 'button';
    rec.className = 'act rec';
    rec.textContent = '回放';
    rec.addEventListener('click', (event) => {
      event.stopPropagation();
      void this.togglePlayback();
    });
    const full = document.createElement('button');
    full.type = 'button';
    full.className = 'act full';
    full.textContent = '全屏';
    full.addEventListener('click', (event) => {
      event.stopPropagation();
      void this.toggleFullscreen();
    });
    // 底部操作区分两组：左侧功能键（画质、声音、对讲、回放、全屏），右侧云台方向盘，
    // 中间留足间距，避免方向键和功能键挨在一起被误触。
    const toolRow = document.createElement('div');
    toolRow.className = 'tool-row';
    toolRow.append(hd, sound, mic, rec, full);
    acts.append(toolRow);
    const clips = document.createElement('div');
    clips.className = 'clips hidden';
    // 列表内滚动/点选都不要冒泡到 root，否则会误触"放大/还原"把整格收起。
    clips.addEventListener('click', (event) => event.stopPropagation());
    this.actsNode = acts;
    this.recNode = rec;
    this.fullNode = full;
    this.clipsNode = clips;
    root.append(bar, video, state, pad, acts, clips);
    this.soundNode = sound;
    this.hdNode = hd;
    this.micNode = mic;
    root.addEventListener('click', () => {
      root.classList.toggle('expanded');
      this.paintPad();
      if (nativeHevc) {
        if (root.classList.contains('expanded')) this.hideNative();
        else if (this.live) this.showNative();
      }
    });

    this.root = root;
    this.video = video;
    this.stateNode = state;
    this.stateTextNode = stateText;
    this.retryNode = retry;
    this.attachVideoEvents();
  }

  attachVideoEvents() {
    const video = this.video;
    video.addEventListener('loadedmetadata', () => this.resume());
    video.addEventListener('canplay', () => this.resume());
    video.addEventListener('playing', () => {
      this.playError = '';
    });
    video.addEventListener('error', () => {
      const error = video.error;
      this.mediaError = error ? `media${error.code}` : 'media';
    });
  }

  /// 格子已经挂进页面后再创建播放器。老 WebView 在游离节点上创建 MSE
  /// 可能不报错但永远不出画，这是安卓 11 全黑的关键差异之一。
  start() {
    if (this.destroyed) return;
    this.attachVideoEvents();
    if (nativeHevc) {
      // HEVC 交给原生层；等第一帧事件到达时再显示对应原生画面。
      this.video.style.visibility = 'hidden';
      this.updateNativeBounds(false);
      return;
    }
    if (!this.player) this.player = this.buildPlayer();
    this.resume();
    if (this.queue.length && this.push) {
      const pending = this.queue.splice(0);
      for (const item of pending) this.push(item);
    }
  }

  updateNativeBounds(visible) {
    if (!nativeHevc || this.destroyed) return;
    const rect = this.video.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      // 格子还没完成布局时不要把 nativeVisible 留在 true，否则后续每一帧
      // 都会以为已经定位过，原生层永远停在 1x1。
      this.nativeVisible = false;
      return;
    }
    void invoke('mobile_native_bounds', {
      id: this.nativeId,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      visible: Boolean(visible),
    }).catch(() => {});
  }

  showNative() {
    this.nativeVisible = true;
    this.updateNativeBounds(true);
  }

  hideNative() {
    this.nativeVisible = false;
    this.updateNativeBounds(false);
  }

  resume() {
    const video = this.video;
    if (!video || this.destroyed || this.playPending) return;
    if (!video.paused) return;
    this.playPending = true;
    const playing = video.play();
    if (playing && typeof playing.catch === 'function') {
      playing
        .catch((error) => {
          this.playError = error?.message || String(error);
        })
        .finally(() => {
          this.playPending = false;
        });
    } else {
      this.playPending = false;
    }
  }

  makeVideoElement() {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.autoplay = true;
    return video;
  }

  buildPlayer() {
    const tile = this;
    class IpcLoader {
      constructor() {
        this._status = 0;
        this.type = 'mijia-session';
        this.offset = 0;
        this.detach = undefined;
        this.needStashBuffer = false;
      }
      get status() {
        return this._status;
      }
      isWorking() {
        return this._status === 2;
      }
      open() {
        this._status = 2;
        tile.push = (buffer) => {
          if (this._status !== 2 || tile.destroyed) return;
          const start = this.offset;
          this.offset += buffer.byteLength;
          this.onDataArrival(buffer, start, this.offset);
        };
      }
      abort() {
        this._status = 4;
        tile.push = undefined;
      }
      destroy() {
        this.abort();
      }
    }
    const player = mpegts.createPlayer(
      { type: 'mpegts', isLive: true, hasAudio: false, hasVideo: true, url: 'session' },
      {
        customLoader: IpcLoader,
        enableWorker: false,
        enableStashBuffer: false,
        lazyLoad: false,
        liveBufferLatencyChasing: true,
        liveBufferLatencyMaxLatency: 2,
        liveBufferLatencyMinRemain: 0.5,
        autoCleanupSourceBuffer: true,
        autoCleanupMaxBackwardDuration: 30,
        autoCleanupMinBackwardDuration: 15,
      },
    );
    player.on(mpegts.Events.ERROR, (type, detail) => {
      this.mediaError = `${type}:${detail}`;
      // 旧版遇到瞬时 MSE 错误后继续接收后续分片，等关键帧恢复；不要第一次错误就
      // 永久停喂把整格锁成黑屏。重试按钮仍由请求重试路径单独打开。
      this.setState('error', '画面中断，正在重连');
      console.warn('mpegts', type, detail);
    });
    player.attachMediaElement(this.video);
    player.load();
    this.resume();
    return player;
  }

  /// 直播切回放、回放切直播都是换了一路 TS 流，旧播放器里的
  /// PAT/PMT 和 PES 时间轴已经对不上，只 load() 会卡在最后一帧，
  /// 必须把 mpegts 实例整个重建。
  /// 同时换掉 <video> 节点：Android WebView 的 MSE 在同一个元素上反复
  /// attach/detach 会残留旧的 SourceBuffer，几次之后就可能黑屏甚至把
  /// WebView 渲染进程拖崩。换新节点能让旧解码器彻底释放。
  rebuildPlayer(force = false) {
    if (this.destroyed) return;
    const now = Date.now();
    if (!force && now - (this.lastRebuildAt || 0) < 900) return;
    if (!force) {
      this.rebuildTimes = this.rebuildTimes.filter((at) => now - at < 60000);
      if (this.rebuildTimes.length >= 5) {
        this.feedSuspended = true;
        this.showRetry('画面反复中断，请点重试');
        return;
      }
      this.rebuildTimes.push(now);
    } else {
      // 只有用户点重试、回放起播这类明确动作才强制重建，顺便重置预算。
      this.feedSuspended = false;
      this.suspendedByError = false;
      this.rebuildTimes = [];
      this.rebuildTimes.push(now);
    }
    this.lastRebuildAt = now;
    this.pendingRebuild = false;
    if (this.player) {
      try {
        this.player.pause();
        this.player.unload();
        this.player.detachMediaElement();
        this.player.destroy();
      } catch {
        /* 播放器可能已经释放 */
      }
    }
    this.push = undefined;
    this.queue = [];
    this.waitingKeyframe = true;
    const previous = this.video;
    const video = this.makeVideoElement();
    previous.replaceWith(video);
    this.video = video;
    this.attachVideoEvents();
    try {
      previous.pause();
      previous.removeAttribute('src');
      previous.load();
    } catch {
      /* 旧节点可能已经被 WebView 回收 */
    }
    this.player = this.buildPlayer();
  }

  feed(buffer, revision, keyframe, codec) {
    if (this.destroyed) return;
    if (nativeHevc && codec === 'hevc' && !this.playbackMode) {
      this.codecName = 'hevc';
      this.frameCount += 1;
      // 只在第一次出图时定位原生层；后续每一帧都 invoke 一次 bounds 会把
      // JNI/主线程刷爆，反而让视频卡顿。
      if (!this.nativeVisible) this.showNative();
      return;
    }
    if (nativeHevc) {
      // 这个型号/清晰度如果是 H.264，仍然走原来的 mpegts 路径。
      this.hideNative();
      // start() 在原生模式下把 <video> 藏起来了，切到 H.264/回放时要恢复，
      // 否则 MSE 明明在播，画面仍然是一块黑的。
      this.video.style.visibility = 'visible';
      if (!this.player) {
        this.player = this.buildPlayer();
        this.resume();
      }
    }
    if (this.feedSuspended) return;
    if (codec) this.codecName = String(codec);
    this.frameCount += 1;
    // stream_revision 变化 = 摄像头真的换了流（清晰度切换、回放→直播、重连）。
    // 先别急着拆旧播放器：等新流的关键帧到了再换，旧画面就能一直留在屏幕上，
    // 不会出现“一点回放先黑几秒”的空窗。
    if (revision !== undefined && revision !== null) {
      if (this.streamRevision === undefined) {
        this.streamRevision = revision;
      } else if (revision !== this.streamRevision) {
        this.streamRevision = revision;
        this.pendingRebuild = true;
        this.pendingSince = Date.now();
        this.waitingKeyframe = true;
      }
    }
    if (this.pendingRebuild) {
      // 关键帧最多等 4 秒；有些固件关键帧标记不完整，不能让画面永远停在旧流。
      if (keyframe !== true && Date.now() - this.pendingSince < 4000) return;
      const oldPlayer = this.player;
      // 这是摄像头真正换了一路流（切清晰度/回放切直播/重连），不是故障重试。
      // 用 force 重置重建预算：用户连续切几次清晰度时，不能因为 60 秒内
      // 重建次数到上限就把这一路永久卡在最后一帧。
      this.rebuildPlayer(true);
      if (this.player === oldPlayer) {
        // 理论上 force 不会被节流；保留兜底，下一帧再试。
        this.pendingRebuild = true;
        return;
      }
      this.pendingRebuild = false;
      if (this.feedSuspended) return;
      // 手上这一帧就是新流的第一帧（优先关键帧），直接喂，别再丢一次。
      this.waitingKeyframe = false;
    }
    // 刚重建完的 MSE 必须从关键帧开始喂。若第一批里混进了旧流的 P 帧，
    // Android 的硬件解码器可能直接崩掉，表现为黑屏后闪退。
    if (this.waitingKeyframe) {
      if (keyframe !== true) return;
      this.waitingKeyframe = false;
    }
    this.frameSeq = (this.frameSeq || 0) + 1;
    if (!this.push) {
      if (this.queue.length < 24) this.queue.push(buffer);
      return;
    }
    this.push(buffer);
    if (this.queue.length) {
      const pending = this.queue.splice(0);
      for (const item of pending) this.push(item);
    }
    if (this.video.paused) this.resume();
  }

  setState(state, text) {
    if (this.destroyed) return;
    // 后端可能还认为这一路是 live，但本格已经因为反复重建/解码失败主动停喂。
    // 这时不能被下一轮 live 状态把黑屏和重试按钮盖掉。
    if (state === 'live' && this.feedSuspended) {
      if (this.suspendedByError) {
        this.live = false;
        this.root.classList.remove('live');
        this.root.classList.add('error');
        this.stateName = 'error';
        this.stateTextNode.textContent = '视频解码失败，点重试';
        this.stateNode.classList.add('with-retry');
        this.retryNode.classList.remove('hidden');
        return;
      }
      // 手动重试的换流已经成功：允许这一路恢复喂帧。
      this.feedSuspended = false;
    }
    const wasLive = this.live;
    this.stateName = state;
    this.live = state === 'live';
    this.root.classList.toggle('live', this.live);
    this.root.classList.toggle('error', state === 'error');
    if (nativeHevc && this.codecName === 'hevc') {
      if (this.live) this.showNative();
      else if (['error', 'closed', 'offline'].includes(state)) this.hideNative();
    }
    if (!this.live) this.stateTextNode.textContent = text || '';
    if (this.live) {
      if (!wasLive) {
        this.retrying = false;
        this.resetRetryState();
      }
    } else if (!['error', 'closed', 'offline'].includes(state)) {
      this.hideRetry();
    }
  }

  /// 单路彻底连不上时停在黑屏，只留一个明确的重试按钮。
  /// 这里只改 UI，不触发任何自动重连；点按钮才走 requestRetry。
  showRetry(text) {
    if (this.destroyed) return;
    this.retrying = false;
    this.setState('error', text || '连接失败');
    this.stateNode.classList.add('with-retry');
    this.retryNode.classList.remove('hidden');
  }

  hideRetry() {
    if (!this.retryNode) return;
    this.retryNode.classList.add('hidden');
    this.stateNode.classList.remove('with-retry');
  }

  requestRetry() {
    if (this.destroyed || this.retrying) return;
    this.retrying = true;
    this.hideRetry();
    this.setState('connecting', '正在重新连接…');
    // 用户明确点了重试：清掉解码错误锁，允许这一路重新拉流。
    this.suspendedByError = false;
    this.feedSuspended = true;
    this.rebuildTimes = [];
    this.waitingKeyframe = true;
    if (this.manualRetryHook) this.manualRetryHook();
    else this.retryHook?.();
  }

  resetRetryState() {
    this.retrying = false;
    this.feedSuspended = false;
    this.rebuildTimes = [];
    this.hideRetry();
  }

  setQualities(list) {
    if (!list || !list.length) return;
    this.qualities = list;
    if (!this.currentQualityId) {
      this.currentQualityId = list[0].id;
      if (this.hdNode) this.hdNode.textContent = list[0].label || list[0].id;
    }
  }

  /// 只有支持云台的镜头，放大后才显示方向键。
  setFeatures(features) {
    if (!features) return;
    const lens = Array.isArray(features.lenses)
      ? features.lenses.find((item) => item.id === this.lens)
      : undefined;
    this.ptzSupported = lens ? Boolean(lens.ptz) : Boolean(features.ptz);
    this.playbackSupported = Boolean(features.playback);
    this.talkFormat = features.talkFormat;
    this.paintPad();
  }

  paintPad() {
    if (!this.padNode) return;
    const open = this.root.classList.contains('expanded');
    this.padNode.classList.toggle('hidden', !open || !this.ptzSupported);
    if (this.actsNode) {
      this.actsNode.classList.toggle('hidden', !open);
      this.recNode.classList.toggle('hidden', !this.playbackSupported);
    }
    if (!open && this.clipsNode) {
      this.clipsNode.classList.add('hidden');
      this.root.classList.remove('clips-open');
    }
  }

  /// 回放：先取存储卡录像索引，点一段开始播，再点一次回到直播。
  async togglePlayback() {
    if (!this.playbackHook || !this.liveHook) return;
    if (this.playbackMode) {
      this.playbackMode = false;
      if (this.recNode) {
        this.recNode.textContent = '回放';
        this.recNode.classList.remove('on');
      }
      this.clipsNode.classList.add('hidden');
      this.root.classList.remove('clips-open');
      this.setState('waiting-frame', '正在切回直播…');
      // 不要在这里立刻重建播放器：直播流真正到达时 stream_revision 会变，
      // feed() 里只重建这一次。以前这里先重建、revision 变化又重建，
      // 连续两次销毁/创建 MSE，Android WebView 会黑屏甚至闪退。
      // 先丢掉回放残留帧，避免它们被塞进下一路直播。
      this.queue = [];
      this.frameSeq = 0;
      window.clearTimeout(this.playbackRebuildTimer);
      const before = this.streamRevision;
      try {
        await this.liveHook();
      } catch (error) {
        flash(`返回直播失败：${error?.message || error}`);
      }
      // 个别型号收到切回指令后根本不换流，5 秒还没新版本就整路重连一次。
      window.setTimeout(() => {
        if (this.destroyed || this.playbackMode) return;
        if (this.streamRevision === before) this.retryHook?.();
      }, 5000);
      return;
    }
    if (this.recNode) this.recNode.textContent = '加载中';
    try {
      // 原生模式下平时 <video> 是隐藏的；回放走 WebView/MSE，必须先恢复，
      // 并在有回放流时补建播放器。
      if (nativeHevc) {
        this.video.style.visibility = 'visible';
        if (!this.player) this.player = this.buildPlayer();
      }
      const clips = await this.playbackHook();
      if (this.recNode) this.recNode.textContent = '回放';
      if (!clips || !clips.length) {
        this.setState('error', '存储卡里没有找到录像');
        setTimeout(() => this.setState(this.live ? 'live' : 'waiting-frame', ''), 2500);
        return;
      }
      this.renderClips(clips);
    } catch (error) {
      if (this.recNode) this.recNode.textContent = '回放';
      this.setState('error', `回放不可用：${error?.message || error}`);
    }
  }

  renderClips(clips) {
    const box = this.clipsNode;
    // 原生视频层在最上面，录像列表会被它盖住；打开列表先收起原生层，
    // 返回直播后第一帧到达时会自动重新显示。
    if (nativeHevc) this.hideNative();
    box.replaceChildren();
    const head = document.createElement('div');
    head.className = 'clip-head';
    const title = document.createElement('span');
    title.textContent = `存储卡录像 · ${clips.length}段`;
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'clip-back';
    back.textContent = '返回直播';
    back.addEventListener('click', (event) => {
      event.stopPropagation();
      void this.togglePlayback();
    });
    // 回放顶部栏黄圈位置放声音开关，复用现场声音的静音状态和 toggleAudio。
    const clipSound = document.createElement('button');
    clipSound.type = 'button';
    clipSound.className = 'clip-sound';
    clipSound.setAttribute('aria-label', this.audioMuted ? '打开声音' : '关闭声音');
    clipSound.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.2L12 5.8v12.4L7.2 14.5H4z"/><path d="M15.6 9.2a4 4 0 0 1 0 5.6"/></svg>';
    clipSound.addEventListener('click', (event) => {
      event.stopPropagation();
      event.preventDefault();
      this.toggleAudio();
      this.paintClipSound(clipSound);
    });
    this.clipSoundNode = clipSound;
    this.paintClipSound(clipSound);
    head.append(title, clipSound, back);
    const list = document.createElement('div');
    list.className = 'clip-list';
    // 存储卡按分钟存段，一天上千段。以前只画最新 120 段（约两小时），
    // 晚上打开就只看到晚上、白天全被截掉。现在按天分组列全索引：
    // 顶部日期 chips 选天，下面列当天全部时间段， newest 在前，可滚动。
    const two = (value) => String(value).padStart(2, '0');
    const days = new Map();
    for (const clip of clips) {
      const d = new Date(clip.start * 1000);
      const key = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
      if (!days.has(key)) days.set(key, []);
      days.get(key).push(clip);
    }
    const keys = [...days.keys()].sort().reverse();
    // 日期 chips 默认只展示最近 7 天；更早的日期先折叠，点“展开更早日期”再显示。
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const olderKeys = keys.filter((key) => new Date(`${key}T00:00:00`).getTime() < sevenDaysAgo);
    let daysExpanded = false;
    const dayRow = document.createElement('div');
    dayRow.className = 'clip-days';
    const paintDay = (key) => {
      for (const chip of dayRow.children) {
        chip.classList.toggle('on', chip.dataset.day === key);
      }
      list.replaceChildren();
      const rows = (days.get(key) || []).slice().sort((a, b) => b.start - a.start);
      for (const clip of rows) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = clip.event ? 'clip event' : 'clip';
        const time = new Date(clip.start * 1000);
        item.textContent = `${two(time.getHours())}:${two(time.getMinutes())} · ${Math.max(1, Math.round((clip.duration || 60) / 60))}分${clip.event ? ' · 移动' : ''}`;
        item.addEventListener('click', (event) => {
          event.stopPropagation();
          for (const other of list.children) other.classList.remove('on');
          item.classList.add('on');
          void this.startPlayback(clip);
        });
        list.append(item);
      }
    };
    keys.forEach((key) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'clip-day';
      chip.dataset.day = key;
      const older = new Date(`${key}T00:00:00`).getTime() < sevenDaysAgo;
      chip.classList.toggle('older', older);
      if (older) chip.classList.add('hidden');
      chip.textContent = `${key.slice(5)} · ${days.get(key).length}段`;
      chip.addEventListener('click', (event) => {
        event.stopPropagation();
        paintDay(key);
      });
      dayRow.append(chip);
    });
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'clip-more';
    const updateMore = () => {
      more.textContent = daysExpanded ? '收起更早日期' : `展开更早日期（${olderKeys.length}天）`;
      more.classList.toggle('on', daysExpanded);
    };
    more.addEventListener('click', (event) => {
      event.stopPropagation();
      daysExpanded = !daysExpanded;
      for (const chip of dayRow.children) {
        chip.classList.toggle('hidden', chip.classList.contains('older') && !daysExpanded);
      }
      updateMore();
    });
    if (!olderKeys.length) more.classList.add('hidden');
    updateMore();
    if (keys.length) paintDay(keys[0]);
    box.append(head, dayRow, more, list);
    box.classList.remove('hidden');
    this.root.classList.add('clips-open');
  }

  async startPlayback(clip) {
    if (!this.playHook) return;
    // 点选录像后先清掉旧直播缓冲并切到回放状态；否则新录像分片到达前，
    // 界面会一直停在上一段直播最后一帧，看起来像“点了没反应”。
    this.playbackMode = true;
    this.queue = [];
    this.pendingRebuild = false;
    this.waitingKeyframe = true;
    // 回放画面仍由 WebView/MSE 渲染；先把原生实时层藏掉，避免盖住回放。
    if (nativeHevc) this.hideNative();
    this.setState('waiting-frame', '正在载入录像…');
    // 先发命令前就销毁旧直播播放器；即使命令失败，也不会继续保留旧直播画面。
    this.rebuildPlayer(true);
    try {
      await this.playHook(clip);
      if (this.recNode) {
        this.recNode.textContent = '直播';
        this.recNode.classList.add('on');
      }
      // 面板保持打开：回放中可以直接点另一段换时间，不必先退出回放。
      this.clipsNode.classList.remove('hidden');
      window.clearTimeout(this.playbackRebuildTimer);
      this.playbackRebuildTimer = window.setTimeout(() => {
        if (this.destroyed || !this.playbackMode || this.live) return;
        // 10 秒还没有任何新流关键帧，说明这一路回放没起来，给一个明确出口。
        if (!this.pendingRebuild && !this.feedSuspended) {
          this.showRetry('回放没有出画面，点重试');
        }
      }, 10000);
    } catch (error) {
      this.setState('error', `回放失败：${error?.message || error}`);
    }
  }

  /// 全屏：优先用系统全屏 API；WebView 不支持时用 CSS 剧场模式兜底，
  /// 保证按一下一定铺满，再按一下退出。
  async toggleFullscreen() {
    const on = !this.root.classList.contains('theater');
    this.root.classList.toggle('theater', on);
    document.body.classList.toggle('theater-on', on);
    if (this.fullNode) {
      this.fullNode.textContent = on ? '退出全屏' : '全屏';
    }
    if (on) {
      void invoke('mobile_set_orientation', { landscape: true }).catch((error) => {
        flash(`横屏切换失败：${error?.message || error}`);
      });
      try {
        if (!document.fullscreenElement && this.root.requestFullscreen) {
          await this.root.requestFullscreen();
        }
      } catch {
        /* WebView 不支持元素全屏，CSS 已经铺满 */
      }
      try {
        if (screen.orientation && screen.orientation.lock) {
          await screen.orientation.lock('landscape');
        }
      } catch {
        /* 不支持横屏锁定时保持竖屏铺满 */
      }
    } else {
      void invoke('mobile_set_orientation', { landscape: false }).catch(() => {});
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
      } catch {
        /* 已经退出 */
      }
      try {
        if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock();
      } catch {
        /* 忽略 */
      }
    }
    // 横屏/竖屏切换后 CSS 布局要等一帧才稳定，原生视频层晚一点再对齐。
    window.setTimeout(() => {
      if (this.nativeVisible) this.updateNativeBounds(true);
    }, 350);
  }

  cycleQuality() {
    if (!this.qualities.length || !this.qualityHook) return;
    const index = this.qualities.findIndex((item) => item.id === this.currentQualityId);
    const next = this.qualities[(index + 1) % this.qualities.length];
    this.currentQualityId = next.id;
    if (this.hdNode) this.hdNode.textContent = next.label || next.id;
    this.qualityHook(next.id);
  }

  toggleTalk() {
    if (!this.talkHook) return;
    this.talking = !this.talking;
    if (this.micNode) this.micNode.classList.toggle('on', this.talking);
    this.talkHook(this.talking);
    this.applyTalkAudio();
  }

  stopTalk() {
    if (!this.talking) return;
    this.talking = false;
    if (this.micNode) this.micNode.classList.remove('on');
    if (this.talkHook) this.talkHook(false);
    this.applyTalkAudio();
  }

  /// 对讲是半双工：按住说话时关掉本机喇叭，避免现场声音再次被麦克风收进去形成回音。
  /// echoMuted 由整墙统一控制，避免一格格子分别静音时其他格子的声音继续从喇叭放出来。
  applyTalkAudio() {
    if (!this.audioGain) return;
    this.audioGain.gain.value = this.talking || this.audioMuted || this.echoMuted ? 0 : 1;
  }

  setEchoMuted(enabled) {
    this.echoMuted = Boolean(enabled);
    this.applyTalkAudio();
  }

  restart() {
    this.queue = [];
    try {
      this.player.unload();
      this.player.load();
    } catch {
      /* 播放器已经释放 */
    }
  }

  toggleAudio() {
    this.audioMuted = !this.audioMuted;
    this.audioNext = 0;
    this.audioPackets = 0;
    this.audioCodec = undefined;
    this.audioRate = 0;
    if (!this.audioMuted) {
      this.ensureAudio();
      this.hooks.hint('正在打开现场声音…');
    } else if (this.audioGain) {
      // 关闭时立刻把扬声器输出压到 0，不等待下一包音频。
      this.audioGain.gain.value = 0;
    }
    this.paintSound();
    this.applyTalkAudio();
    if (this.audioHook) this.audioHook(!this.audioMuted);
  }

  /// 顶部条上的声音状态：显示后端推下来的真实编码，便于确认音频到底有没有到。
  paintClipSound(node) {
    if (!node) return;
    node.classList.toggle('on', !this.audioMuted);
    node.setAttribute('aria-label', this.audioMuted ? '打开声音' : '关闭声音');
  }

  paintSound() {
    if (!this.soundNode) return;
    this.soundNode.classList.toggle('on', !this.audioMuted);
    this.soundNode.setAttribute('aria-label', this.audioMuted ? '打开声音' : '关闭声音');
    this.paintClipSound(this.clipSoundNode);
    if (!this.vuNode) return;
    if (this.audioMuted) {
      this.vuNode.classList.add('hidden');
      return;
    }
    this.vuNode.classList.remove('hidden');
    const now = Date.now();
    if (now - (this.vuPaintAt || 0) < 150) return;
    this.vuPaintAt = now;
    const codec = this.audioCodec;
    const rate = this.audioRate ? `${Math.round(this.audioRate / 1000)}k` : '';
    this.vuText.textContent = codec ? `${rate}${codec === 'opus' ? ' opus' : ''}` : '无音';
    this.vuBar.style.width = `${Math.round(this.audioLevel * 100)}%`;
  }

  ensureAudio() {
    if (this.audioCtx) {
      if (this.audioCtx.state === 'suspended') void this.audioCtx.resume();
      return;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) {
      this.hooks.hint('此手机浏览器不支持音频播放');
      return;
    }
    this.audioCtx = new Ctx();
    this.audioGain = this.audioCtx.createGain();
    this.applyTalkAudio();
    this.audioGain.connect(this.audioCtx.destination);
    this.audioNext = 0;
    if (this.audioCtx.state === 'suspended') void this.audioCtx.resume();
  }

  /// 统一的 PCM 排程：8k/16k/48k 都交给 AudioContext 重采样。
  playPcm(pcm, rate) {
    if (!this.audioCtx || !pcm || !pcm.length) return;
    const ctx = this.audioCtx;
    if (ctx.state === 'suspended') void ctx.resume();
    let peak = 0;
    for (let i = 0; i < pcm.length; i += 8) {
      const value = Math.abs(pcm[i]);
      if (value > peak) peak = value;
    }
    this.audioLevel = Math.max(this.audioLevel * 0.7, Math.min(1, peak * 1.6));
    const buffer = ctx.createBuffer(1, pcm.length, rate || 8000);
    buffer.copyToChannel(pcm, 0);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.audioGain);
    const now = ctx.currentTime;
    // 留一点抖动缓冲，避免每个包都从“现在”开始导致断音和咔哒声。
    if (this.audioNext < now + 0.05) this.audioNext = now + 0.1;
    else if (this.audioNext > now + 0.8) this.audioNext = now + 0.1;
    source.start(this.audioNext);
    this.audioNext += buffer.duration;
  }

  /// 新版摄像头用 Opus，浏览器只有 WebCodecs 能解；没有就明确告诉用户。
  ensureOpus() {
    if (this.opusBroken) return undefined;
    if (this.opusDecoder) return this.opusDecoder;
    const Decoder = window.AudioDecoder;
    if (!Decoder) {
      this.opusBroken = true;
      return undefined;
    }
    const head = new Uint8Array(19);
    head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // OpusHead
    head[8] = 1;
    head[9] = 1;
    const view = new DataView(head.buffer);
    view.setUint16(10, 0, true);
    view.setUint32(12, 48000, true);
    view.setUint16(16, 0, true);
    head[18] = 0;
    const decoder = new Decoder({
      output: (data) => {
        try {
          const pcm = new Float32Array(data.numberOfFrames);
          data.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
          this.playPcm(pcm, data.sampleRate || 48000);
        } catch {
          /* 单帧解码失败不影响后续 */
        } finally {
          data.close();
        }
      },
      error: () => {
        this.opusBroken = true;
      },
    });
    decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1, description: head });
    this.opusDecoder = decoder;
    this.opusTs = 0;
    return decoder;
  }

  pushAudio(event, bytes) {
    if (this.audioMuted || !bytes.length) return;
    // 默认未静音时 AudioContext 还没建；音频包到达时先补建并恢复，否则整路音频会被静默丢弃。
    if (!this.audioCtx) this.ensureAudio();
    if (!this.audioCtx) return;
    const codec = normalizeCodec(event.codec);
    this.audioPackets += 1;
    this.audioCodec = codec || 'unknown';
    this.audioRate = event.sampleRate || 0;
    if (codec === 'opus') {
      const decoder = this.ensureOpus();
      if (decoder && decoder.state === 'configured') {
        try {
          decoder.decode(
            new EncodedAudioChunk({
              type: 'key',
              timestamp: this.opusTs,
              duration: 20000,
              data: bytes,
            }),
          );
          this.opusTs += 20000;
        } catch {
          this.opusBroken = true;
        }
      }
      this.paintSound();
      return;
    }
    const pcm = decodeAudio(codec, bytes);
    if (pcm && pcm.length) this.playPcm(pcm, event.sampleRate || 8000);
    this.paintSound();
  }

  destroy() {
    this.destroyed = true;
    if (nativeHevc) {
      void invoke('mobile_native_close', { id: this.nativeId }).catch(() => {});
    }
    this.queue = [];
    window.clearTimeout(this.playbackRebuildTimer);
    if (this.opusDecoder) {
      try {
        this.opusDecoder.close();
      } catch {
        /* 已经释放 */
      }
      this.opusDecoder = null;
    }
    if (this.audioCtx) {
      try {
        void this.audioCtx.close();
      } catch {
        /* 已经关掉的音频上下文不再处理 */
      }
      this.audioCtx = null;
    }
    try {
      if (this.player) {
        this.player.pause();
        this.player.unload();
        this.player.detachMediaElement();
        this.player.destroy();
      }
    } catch {
      /* 已经释放过的播放器不再二次处理 */
    }
  }

  diag() {
    const video = this.video;
    let buffered = 0;
    try {
      if (video && video.buffered && video.buffered.length) {
        buffered = video.buffered.end(video.buffered.length - 1) - video.buffered.start(0);
      }
    } catch {
      /* 老 WebView 的 buffered 可能不可读 */
    }
    const mediaError = video?.error ? `m${video.error.code}` : '';
    return [
      (this.device?.name || this.device?.did || '?') + (this.lens ? '/副摄' : ''),
      `st=${this.stateName || '-'}`,
      `codec=${this.codecName || '-'}`,
      `f=${this.frameCount}`,
      `v=${video?.readyState ?? '-'}`,
      `${video?.videoWidth || 0}x${video?.videoHeight || 0}`,
      `buf=${buffered.toFixed(1)}`,
      video?.paused ? 'paused' : 'play',
      `err=${this.mediaError || this.playError || mediaError || '-'}`,
    ].join(' ');
  }
}

class Wall {
  constructor(hooks) {
    this.hooks = hooks;
    this.tiles = new Map();
    this.timer = undefined;
    this.paused = false;
    this.epoch = 0;
    this.failures = 0;
    this.retries = new Map();
    // 某一路放弃自动重连后记在这里，只有用户点格子里的“重试”才清除。
    this.retryStopped = new Set();
    this.retryBusy = new Set();
    this.retryTimers = new Map();
    this.manualRetryPending = new Set();
    // 连续点清晰度时不要并发发多条命令：只保留最后一次，避免摄像头
    // 连续换流、前端连续重建 MSE，最后卡死在某一帧。
    this.qualityBusy = new Set();
    this.qualityPending = new Map();
    // 当前正在对讲的摄像头。对讲是整机半双工：任何一路开麦时，所有格子的
    // 现场声音都要静音，否则其他格子的喇叭声会被手机麦克风收进去形成回音。
    this.talkDid = undefined;
    // 安卓 11 的系统 WebView 可能还不支持 CSS aspect-ratio；这里用宽度算一次
    // 16:9 高度，保证老设备上格子不会塌成一条黑边。
    window.addEventListener('resize', () => this.layoutTiles());
    this.diagNode = document.getElementById('diag');
    this.diagVisible = false;
    this.diagTaps = 0;
    this.diagTapTimer = 0;
    const title = document.querySelector('.top-row h1');
    title?.addEventListener('click', () => {
      this.diagTaps += 1;
      window.clearTimeout(this.diagTapTimer);
      this.diagTapTimer = window.setTimeout(() => {
        this.diagTaps = 0;
      }, 1500);
      if (this.diagTaps < 5) return;
      this.diagTaps = 0;
      this.diagVisible = !this.diagVisible;
      this.diagNode?.classList.toggle('hidden', !this.diagVisible);
      this.paintDiag();
    });
    window.setInterval(() => this.paintDiag(), 1000);
  }

  paintDiag() {
    if (!this.diagVisible || !this.diagNode) return;
    let mse = false;
    let avc = false;
    let hevc = false;
    try {
      mse = typeof MediaSource !== 'undefined';
      if (mse) {
        avc = MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"');
        hevc = MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"');
      }
    } catch {
      /* 只用于诊断 */
    }
    const ua = navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] || navigator.userAgent;
    const lines = [`${ua} MSE=${mse} avc=${avc} hevc=${hevc}`];
    for (const tile of this.tiles.values()) lines.push(tile.diag());
    this.diagNode.textContent = lines.join('\n');
  }

  layoutTiles() {
    // 墙模式下格子高度由 grid 行高（1fr 均分）控制，不再写死 16:9，
    // 否则内联高度会把格子压在上半格，下方露出黑色空带。
    for (const tile of this.tiles.values()) {
      tile.root.style.height = '';
    }
    if (nativeHevc) {
      requestAnimationFrame(() => {
        for (const tile of this.tiles.values()) {
          if (tile.nativeVisible) tile.updateNativeBounds(true);
        }
      });
    }
  }

  async open(homeId, devices) {
    // 调用方已经 wall.close() 并挂好新的格子，这里不能再清一遍，否则格子会被抹掉。
    this.homeId = homeId;
    this.devices = devices;
    this.epoch += 1;
    const epoch = this.epoch;
    const generation = (this.localGeneration = (this.localGeneration || 0) + 1);
    try {
      const id = await invoke('mobile_monitor_create', {
        homeId,
        generation,
        dids: devices.map((device) => device.did),
      });
      if (epoch !== this.epoch) return;
      this.id = id;
      this.generation = generation;
      this.hooks.ready(devices.length);
      this.schedule(0);
    } catch (error) {
      this.hooks.error(error);
      this.hooks.hint('无法建立监控会话，点“重连”重试');
    }
  }

  prepare(devices) {
    this.devices = devices;
  }

  /// 同一台设备可能有多个镜头（双摄），每个镜头单独一格。
  ensureTile(did, lens) {
    const key = `${did}|${lens}`;
    const existing = this.tiles.get(key);
    if (existing) return existing;
    const device = (this.devices || []).find((item) => item.did === did);
    if (!device) return undefined;
    const tile = new Tile(device, lens);
    tile.audioHook = (enabled) => {
      if (!this.id) return;
      invoke('mobile_monitor_listen', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
        did,
        enabled,
      }).catch(() => {});
    };
    tile.qualityHook = (quality) => void this.setQuality(did, quality);
    tile.talkHook = (enabled) => void this.setTalk(did, enabled);
    tile.ptzHook = (direction) => {

      if (!this.id) return;
      invoke('mobile_monitor_ptz', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
        did,
        direction,
      }).catch((error) => this.hooks.hint(`云台：${error?.message || error}`));
    };
    tile.playbackHook = () =>
      this.id
        ? invoke('mobile_recordings', {
            homeId: this.homeId,
            generation: this.generation,
            id: this.id,
            did,
          })
        : Promise.resolve([]);
    tile.playHook = (clip) =>
      this.id
        ? invoke('mobile_playback', {
            homeId: this.homeId,
            generation: this.generation,
            id: this.id,
            did,
            start: clip.start,
            channel: clip.channel ?? 0,
          })
        : Promise.reject(new Error('未连接'));
    tile.liveHook = () =>
      this.id
        ? invoke('mobile_live', {
            homeId: this.homeId,
            generation: this.generation,
            id: this.id,
            did,
          })
        : Promise.resolve();
    tile.retryHook = () => this.retryDevice(did, true);
    tile.manualRetryHook = () => this.manualRetry(did);
    this.tiles.set(key, tile);
    this.hooks.grid.append(tile.root);
    // 必须先把 video 挂进文档，再创建 MSE 播放器：Android 11 的 WebView 92
    // 在游离节点上 load() 可能永远不进入 playing，界面却是 live（全黑）。
    tile.start();
    requestAnimationFrame(() => this.layoutTiles());
    return tile;
  }

  tilesOf(did) {
    const prefix = `${did}|`;
    const found = [];
    for (const [key, tile] of this.tiles) if (key.startsWith(prefix)) found.push(tile);
    return found;
  }

  async setQuality(did, quality) {
    if (!this.id) return;
    this.qualityPending.set(did, quality);
    if (this.qualityBusy.has(did)) return;
    this.qualityBusy.add(did);
    try {
      while (this.qualityPending.has(did)) {
        const next = this.qualityPending.get(did);
        this.qualityPending.delete(did);
        await invoke('mobile_monitor_quality', {
          homeId: this.homeId,
          generation: this.generation,
          id: this.id,
          did,
          quality: next,
        });
      }
      // 不要在这里定时 rebuildPlayer。摄像头换清晰度后 stream_revision 会变，
      // feed() 会等新流的关键帧到了只重建一次；这里再定时重建会和 feed 的
      // 重建叠在一起，连续切几次分辨率就会把 MSE 播放器卡死在最后一帧。
    } catch (error) {
      this.hooks.hint(`清晰度切换失败：${error?.message || error}`);
    } finally {
      this.qualityBusy.delete(did);
      if (this.qualityPending.has(did)) void this.setQuality(did, this.qualityPending.get(did));
    }
  }

  async setTalk(did, enabled) {
    if (!this.id) return;
    const setAllEchoMuted = (muted) => {
      for (const tile of this.tiles.values()) tile.setEchoMuted(muted);
    };
    if (enabled) {
      // 同一时间只允许一路对讲：切换摄像头时先把其他格子的麦克风状态收掉，
      // 再统一静音整墙喇叭，保证半双工。
      this.talkDid = did;
      for (const tile of this.tiles.values()) {
        if (tile.device.did !== did && tile.talking) {
          tile.talking = false;
          tile.micNode?.classList.remove('on');
        }
      }
      setAllEchoMuted(true);
    } else if (this.talkDid === did) {
      this.talkDid = undefined;
      setAllEchoMuted(false);
    }
    try {
      await invoke('mobile_monitor_talk', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
        did,
        enabled,
      });
      if (enabled) await this.startMic(did);
      else this.stopMic();
    } catch (error) {
      this.hooks.hint(`对讲失败：${error?.message || error}`);
      if (this.talkDid === did) {
        this.talkDid = undefined;
        setAllEchoMuted(false);
      }
      for (const tile of this.tilesOf(did)) tile.stopTalk();
    }
  }

  async startMic(did) {
    this.stopMic();
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('系统未授予麦克风权限，请在设置里允许录音');
      }
      const tile = this.tilesOf(did)[0];
      const talk = tile?.talkFormat;
      const codec = normalizeCodec(talk?.codec || 'pcma');
      const rate = talk?.sampleRate === 16000 ? 16000 : 8000;
      if (!['opus', 'pcma'].includes(codec)) {
        throw new Error('此型号的对讲编码尚未支持。');
      }
      const AudioEncoder = window.AudioEncoder;
      const AudioData = window.AudioData;
      const opusConfig = {
        codec: 'opus',
        sampleRate: rate,
        numberOfChannels: 1,
        bitrate: 48000,
        opus: { frameDuration: 20000, application: 'voip', signal: 'voice', complexity: 10 },
      };
      if (codec === 'opus' && (!AudioEncoder || !AudioData || !(await AudioEncoder.isConfigSupported(opusConfig)).supported)) {
        throw new Error('当前系统不支持此摄像头需要的 Opus 对讲编码。');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          // 浏览器自带降噪/增益会吃掉轻声结尾、放大风扇噪音；这里改为代码内做降噪和电平控制。
          noiseSuppression: false,
          autoGainControl: false,
          sampleRate: 48000,
          sampleSize: 16,
        },
      });
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      if (ctx.state === 'suspended') await ctx.resume();
      const source = ctx.createMediaStreamSource(stream);
      const conditioning = new MicrophoneConditioning(rate);
      const queue = [];
      let sending = false;
      let encoder;
      let samples = 0;
      const enqueue = (bytes) => {
        if (!this.mic) return;
        queue.push(bytesToBase64(bytes));
        if (queue.length > 12) {
          this.stopMic();
          this.hooks.hint('麦克风发送积压，通话已结束。');
          return;
        }
        if (sending) return;
        sending = true;
        void (async () => {
          try {
            while (queue.length) {
              await invoke('mobile_monitor_mic', {
                homeId: this.homeId,
                generation: this.generation,
                id: this.id,
                did,
                packet: queue.shift(),
              });
            }
          } catch {
            /* 发送失败由对讲开关和重试流程兜底。 */
          } finally {
            sending = false;
          }
        })();
      };
      const frames = new CameraMicrophoneFrames(rate, (input) => {
        if (codec === 'pcma') {
          enqueue(encodePcma(input));
          return;
        }
        if ((encoder?.encodeQueueSize ?? 0) > 8) return;
        const frame = new AudioData({
          format: 'f32-planar',
          sampleRate: rate,
          numberOfFrames: input.length,
          numberOfChannels: 1,
          timestamp: Math.round((samples * 1_000_000) / rate),
          data: input,
        });
        samples += input.length;
        try {
          encoder.encode(frame);
        } finally {
          frame.close();
        }
      });
      if (codec === 'opus') {
        encoder = new AudioEncoder({
          output: (packet) => {
            const bytes = new Uint8Array(packet.byteLength);
            packet.copyTo(bytes);
            enqueue(bytes);
          },
          error: (error) => this.hooks.hint(`麦克风编码失败：${error?.message || error}`),
        });
        encoder.configure(opusConfig);
      }
      const processor = ctx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0);
        conditioning.process(input, event.inputBuffer.sampleRate);
        frames.push(input, event.inputBuffer.sampleRate);
      };
      source.connect(processor);
      processor.connect(ctx.destination);
      this.mic = { stream, ctx, source, processor, encoder, conditioning, frames, queue };
      void invoke('mobile_audio_call', { enabled: true }).catch(() => {});
      this.hooks.hint('对讲已开启，对着手机说话');
    } catch (error) {
      this.hooks.hint(`麦克风不可用：${error?.message || error}`);
      for (const tile of this.tilesOf(did)) tile.stopTalk();
      throw error;
    }
  }

  stopMic() {
    if (!this.mic) return;
    void invoke('mobile_audio_call', { enabled: false }).catch(() => {});
    const mic = this.mic;
    this.mic = undefined;
    mic.queue.length = 0;
    try {
      mic.processor.disconnect();
      mic.source.disconnect();
      if (mic.encoder && mic.encoder.state !== 'closed') mic.encoder.close();
      for (const track of mic.stream.getTracks()) track.stop();
      void mic.ctx.close();
    } catch {
      /* 已经释放 */
    }
  }

  /// 只重连一路，并保证同一路不会有两个 launch 同时跑。
  /// rebuild 只在用户明确点重试/回放切直播兜底时为 true，避免自动重试也反复换播放器。
  retryDevice(did, rebuild = false) {
    // 已经放弃自动重连的这一路，除了用户点格子里的“重试”，任何兜底都不再拉。
    if (this.retryStopped.has(did)) return false;
    const timer = this.retryTimers.get(did);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(did);
    return this.attemptRetry(did, rebuild);
  }

  attemptRetry(did, rebuild) {
    if (!this.id || this.retryBusy.has(did)) return false;
    const epoch = this.epoch;
    this.retryBusy.add(did);
    if (rebuild) {
      // 强制重建前先停喂，避免旧 MSE 把新流的前几帧吃掉/解崩。
      for (const tile of this.tilesOf(did)) tile.feedSuspended = true;
    }
    invoke('mobile_monitor_retry', {
      homeId: this.homeId,
      generation: this.generation,
      id: this.id,
      did,
    })
      .then(() => {
        if (epoch !== this.epoch) return;
        if (rebuild) {
          setTimeout(() => {
            if (epoch !== this.epoch) return;
            for (const tile of this.tilesOf(did)) tile.rebuildPlayer(true);
          }, 1200);
        }
      })
      .catch((error) => {
        if (epoch !== this.epoch) return;
        // 重连命令本身失败时，把这一路停在黑屏 + 重试按钮，不进入无限循环。
        this.manualRetryPending.delete(did);
        this.retryStopped.add(did);
        const text = `重试失败：${error?.message || error}`;
        for (const tile of this.tilesOf(did)) tile.showRetry(text);
      })
      .finally(() => this.retryBusy.delete(did));
    return true;
  }

  /// 用户点了某一格的重试：只清这一路的放弃标记，重新拉取一次。
  manualRetry(did) {
    if (!this.id) return;
    this.retryStopped.delete(did);
    this.manualRetryPending.add(did);
    this.retries.set(did, 0);
    const timer = this.retryTimers.get(did);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(did);
    for (const tile of this.tilesOf(did)) {
      tile.resetRetryState();
      tile.retrying = true;
      tile.setState('connecting', '正在重新连接…');
    }
    if (!this.attemptRetry(did, true)) {
      // 上一轮 launch 还没结束；不要叠加，把界面交回下一次状态刷新。
      this.manualRetryPending.delete(did);
      for (const tile of this.tilesOf(did)) tile.feedSuspended = false;
    } else {
      // 等 1.2 秒后的强制重建换掉旧播放器，期间旧解码器不再接收新帧。
      for (const tile of this.tilesOf(did)) tile.feedSuspended = true;
    }
  }

  /// 自动重试最多 2 次；超过就停在这一路的黑屏上，只留手动“重试”。
  scheduleRetry(did, retryable = true) {
    if (!this.id || this.paused || this.retryStopped.has(did) || this.manualRetryPending.has(did)) return;
    // 轮询每 180ms 都会看到同一个 error；已经有定时器或正在 launch 时不能重复计数。
    if (this.retryTimers.has(did) || this.retryBusy.has(did)) return;
    const count = this.retries.get(did) || 0;
    if (!retryable || count >= 2) {
      this.retryStopped.add(did);
      const text = retryable ? '多次连接失败，点重试' : '这一路暂不可用，点重试';
      for (const tile of this.tilesOf(did)) tile.showRetry(text);
      return;
    }
    this.retries.set(did, count + 1);
    const epoch = this.epoch;
    const timer = this.retryTimers.get(did);
    if (timer) clearTimeout(timer);
    this.retryTimers.set(
      did,
      setTimeout(() => {
        this.retryTimers.delete(did);
        if (epoch !== this.epoch || !this.id || this.paused || this.retryStopped.has(did)) return;
        this.attemptRetry(did, false);
      }, 2500 + count * 3500),
    );
  }

  /// 摄像头重连后监听位会回到默认值，隔几秒重申一次，声音才不会断。
  keepAudio() {
    if (Date.now() - (this.audioPingAt || 0) < 6000) return;
    this.audioPingAt = Date.now();
    const dids = new Set();
    for (const tile of this.tiles.values()) {
      if (!tile.audioMuted && tile.device) dids.add(tile.device.did);
    }
    for (const did of dids) {
      invoke('mobile_monitor_listen', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
        did,
        enabled: true,
      }).catch(() => {});
    }
  }

  schedule(delay) {
    if (this.paused) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.poll(), delay);
  }

  async poll() {
    if (this.paused || !this.id) return;
    const epoch = this.epoch;
    try {
      const rows = await invoke('mobile_monitor_read', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
      });
      if (epoch !== this.epoch) return;
      this.failures = 0;
      for (const row of rows) {
        for (const event of row.events || []) {
          const tile = this.ensureTile(row.did, event.lensId ?? 0);
          if (!tile || !event.data) continue;
          try {
            if (event.state === 'audio') tile.pushAudio(event, new Uint8Array(base64ToBuffer(event.data)));
            else tile.feed(base64ToBuffer(event.data), event.streamRevision, event.keyframe, event.codec);
          } catch {
            /* 单帧损坏不影响整墙 */
          }
        }
        if (row.qualities && row.qualities.length) {
          // 只要两档：流畅（最低）和最高画质，避免中间档来回切。
          const list = row.qualities;
          const wanted = list.length > 2 ? [list[0], list[list.length - 1]] : list;
          for (const tile of this.tilesOf(row.did)) tile.setQualities(wanted);
        }
        if (row.features) {
          for (const tile of this.tilesOf(row.did)) tile.setFeatures(row.features);
        }
        const text = this.stateText(row);
        for (const tile of this.tilesOf(row.did)) tile.setState(row.state, text);
        if (row.state === 'error') {
          this.scheduleRetry(row.did, row.error?.retryable !== false);
        } else if (row.state === 'closed' || row.state === 'offline') {
          // 休眠/离线不自动重连，只在这一格留一个手动重试按钮。
          const timer = this.retryTimers.get(row.did);
          if (timer) clearTimeout(timer);
          this.retryTimers.delete(row.did);
          this.retryStopped.add(row.did);
          for (const tile of this.tilesOf(row.did)) tile.showRetry(text || '这一路暂不可用，点重试');
        } else if (row.state === 'live' || row.state === 'connecting') {
          // 已经从失败里恢复，撤掉还没触发的旧定时器，别把健康画面再拉一次。
          const timer = this.retryTimers.get(row.did);
          if (timer) clearTimeout(timer);
          this.retryTimers.delete(row.did);
          this.manualRetryPending.delete(row.did);
          if (row.state === 'live') {
            // 只有真正出画面才清零重试次数；connecting 是每次重连的中间态，
            // 不能在这里清零，否则自动重试永远到不了上限。
            this.retryStopped.delete(row.did);
            this.retries.set(row.did, 0);
          }
          // 画面就绪后补订阅音频：Tile 默认未静音，错过格子创建时的首次命令也能在出画面后拿到音频流。
          const tile = this.ensureTile(row.did, row.events?.[0]?.lensId ?? 0);
          if (tile && tile.audioHook) tile.audioHook(true);
        }
      }
      this.hooks.hint('');
      this.keepAudio();
      this.schedule(this.devices.length >= 5 ? 180 : POLL_INTERVAL);
    } catch (error) {
      if (epoch !== this.epoch) return;
      this.failures += 1;
      if (this.failures >= 3) {
        this.hooks.error(error);
        this.hooks.hint('读取画面失败，正在重试');
      }
      this.schedule(Math.min(5000, 400 * this.failures));
    }
  }

  stateText(row) {
    if (row.state === 'offline') return '设备离线，点重试';
    if (row.state === 'closed') return '摄像机休眠中，点重试唤醒';
    if (row.state === 'connecting') return '连接中…';
    if (row.state === 'waiting-frame') return '已连上，等首帧';
    if (row.state === 'error') return row.error?.message || '播放失败，点重试';
    return '';
  }

  pause(value) {
    this.paused = value;
    if (value) {
      this.hiddenAt = Date.now();
      clearTimeout(this.timer);
      return;
    }
    // 切后台时系统会掐断 P2P，回来必须整组重建，接着旧会话只会一直读到失效帧。
    const away = Date.now() - (this.hiddenAt || 0);
    if (away > 1500) void this.reconnect();
    else this.schedule(0);
  }

  /// 回前台自动重连：停掉旧会话、丢掉播放器里的死流、重新拉起整墙。
  async reconnect() {
    if (!this.homeId || !this.devices || !this.devices.length) return;
    this.epoch += 1;
    const epoch = this.epoch;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.id) {
      void invoke('mobile_monitor_stop', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
      }).catch(() => {});
      this.id = undefined;
    }
    this.failures = 0;
    this.resetRetryBookkeeping();
    this.audioPingAt = 0;
    for (const tile of this.tiles.values()) tile.restart();
    const generation = (this.localGeneration = (this.localGeneration || 0) + 1);
    try {
      const id = await invoke('mobile_monitor_create', {
        homeId: this.homeId,
        generation,
        dids: this.devices.map((device) => device.did),
      });
      if (epoch !== this.epoch) return;
      this.id = id;
      this.generation = generation;
      this.hooks.hint('');
      this.schedule(0);
    } catch (error) {
      if (epoch !== this.epoch) return;
      this.hooks.hint('重连失败，正在再试一次');
      setTimeout(() => {
        if (epoch === this.epoch) void this.reconnect();
      }, 2500);
    }
  }

  resetRetryBookkeeping() {
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.retryStopped.clear();
    this.retryBusy.clear();
    this.manualRetryPending.clear();
    this.retries.clear();
  }

  close() {
    this.epoch += 1;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.resetRetryBookkeeping();
    this.stopMic();
    if (this.id) {
      void invoke('mobile_monitor_stop', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
      }).catch(() => {});
    }
    this.id = undefined;
    for (const tile of this.tiles.values()) tile.destroy();
    this.tiles.clear();
    this.hooks.grid.replaceChildren();
  }
}

let hintTimer = 0;

const wall = new Wall({
  grid: el('grid'),
  ready(count) {
    el('summary').textContent = `${count} 路画面`;
  },
  error(error) {
    console.warn('wall', error);
  },
  hint(text) {
    const node = el('notice');
    if (!text) return;
    node.textContent = text;
    node.classList.remove('hidden');
    // 以前每次轮询都会把它清空，切清晰度/横屏的报错一闪就没了；
    // 现在统一停 4 秒再自动收起。
    window.clearTimeout(hintTimer);
    hintTimer = window.setTimeout(() => {
      node.textContent = '';
      node.classList.add('hidden');
    }, 4000);
  },
});

let pendingUpdate = null;
let updateChecking = false;

async function checkUpdate(silent = false) {
  if (updateChecking) return;
  updateChecking = true;
  const button = el('update');
  if (button) button.classList.add('busy');
  try {
    const info = await invoke('mobile_check_update', { current: APP_VERSION });
    if (!info.hasUpdate) {
      if (!silent) wall.hooks.hint(`已是最新版本 ${APP_VERSION}`);
      return;
    }
    pendingUpdate = info;
    el('update-version').textContent = `v${info.version}`;
    el('update-notes').textContent = info.notes || '有新版本可用。';
    el('update-status').textContent = info.size
      ? `安装包 ${(Number(info.size) / 1048576).toFixed(1)} MB`
      : '';
    el('update-mask').classList.remove('hidden');
  } catch (error) {
    if (!silent) wall.hooks.hint(`检查更新失败：${error?.message || error}`);
  } finally {
    updateChecking = false;
    if (button) button.classList.remove('busy');
  }
}

function showUpdateProgress(percent: number, downloaded: number, total: number) {
  const progress = el('update-progress');
  const bar = el('update-progress-bar');
  const status = el('update-status');
  progress.classList.remove('hidden');
  progress.setAttribute('aria-valuenow', String(percent));
  bar.style.width = `${percent}%`;
  const sizeText = total > 0
    ? `${(downloaded / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`
    : `${(downloaded / 1048576).toFixed(1)} MB`;
  status.textContent = `正在下载安装包… ${percent}%（${sizeText}）`;
}

function hideUpdateProgress() {
  const progress = el('update-progress');
  const bar = el('update-progress-bar');
  progress.classList.add('hidden');
  bar.style.width = '0';
  progress.setAttribute('aria-valuenow', '0');
}

async function installPendingUpdate() {
  if (!pendingUpdate) return;
  const status = el('update-status');
  const button = el('update-install');
  button.disabled = true;
  showUpdateProgress(0, 0, pendingUpdate.size || 0);
  let unlisten: (() => void) | undefined;
  try {
    unlisten = await listen<{ downloaded: number; total: number; percent: number }>(
      'mobile-update-progress',
      (event) => {
        const payload = event.payload;
        showUpdateProgress(payload.percent, payload.downloaded, payload.total);
      },
    );
    const path = await invoke('mobile_download_update', {
      url: pendingUpdate.apkUrl,
      pagesUrl: pendingUpdate.pagesUrl || null,
      fallbackUrl: pendingUpdate.githubUrl || null,
      expectedSha256: pendingUpdate.sha256 || null,
    });
    hideUpdateProgress();
    status.textContent = '下载完成，正在打开安装器…';
    await invoke('mobile_install_update', { path });
    status.textContent = '如果没弹出安装界面，请在系统设置里允许“安装未知应用”后，再点一次“下载并安装”。';
  } catch (error) {
    hideUpdateProgress();
    status.textContent = `更新失败：${error?.message || error}`;
  } finally {
    unlisten?.();
    button.disabled = false;
  }
}

el('update').addEventListener('click', () => void checkUpdate(false));
el('update-later').addEventListener('click', () => el('update-mask').classList.add('hidden'));
el('update-mask').addEventListener('click', (event) => {
  if (event.target === el('update-mask')) el('update-mask').classList.add('hidden');
});
el('update-install').addEventListener('click', () => void installPendingUpdate());

async function enterWall() {
  const homes = await invoke('mobile_homes', { force: false });
  if (!homes.length) {
    show('empty');
    return;
  }
  currentHomeId = homes[0].id;
  fillHomes(homes);
  show('wall');
  await loadHome(homes[0].id);
}

async function loadHome(homeId) {
  currentHomeId = homeId;
  wall.close();
  const devices = await invoke('mobile_cameras', { homeId });
  const online = devices.filter((device) => device.online);
  const candidates = online.length ? online : devices;
  // 档位决定格子排布（与桌面端一致）；实际接入路数不超过后端解码上限 25。
  const { columns, rows } = monitorPresetGrid(wallPreset);
  const chosen = candidates.slice(0, Math.min(MAX_PAGE, wallPreset));
  if (!chosen.length) {
    show('empty');
    return;
  }
  wall.prepare(chosen);
  const grid = el('grid');
  grid.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
  grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
  for (const device of chosen) {
    wall.ensureTile(device.did, 0);
  }
  await wall.open(homeId, chosen);
}

// ── 数据看板：五张统计卡 + 在线/离线筛选 ────────────────────────────────
// 判定口径与桌面端共用 src/device-categories.ts，两边不会各写一套正则。

function fillHomes(homes) {
  const options = homes.map((home) => {
    const option = document.createElement('option');
    option.value = home.id;
    option.textContent = home.name;
    return option;
  });
  const wallSelect = el('home');
  const dashSelect = el('dash-home');
  wallSelect.replaceChildren(...options.map((node) => node.cloneNode(true)));
  dashSelect.replaceChildren(...options);
  if (currentHomeId) {
    wallSelect.value = currentHomeId;
    dashSelect.value = currentHomeId;
  }
}

let dashDevices = [];
let dashMonitors = [];

function chip(label, value, extra, devices, kind) {
  const node = document.createElement(devices.length ? 'button' : 'div');
  node.className = 'dash-chip';
  if (devices.length) {
    node.type = 'button';
    node.addEventListener('click', () => openSheet(label, devices, kind));
  }
  const name = document.createElement('span');
  name.className = 'dash-chip-label';
  name.textContent = label;
  const strong = document.createElement('strong');
  strong.textContent = value;
  node.append(name, strong);
  if (extra) {
    const tail = document.createElement('span');
    tail.className = 'dash-chip-extra';
    tail.textContent = extra;
    node.append(tail);
  }
  return node;
}

function renderOverview(devices, monitors) {
  dashDevices = devices;
  dashMonitors = monitors;
  const counts = overviewCounts(devices, monitors.length);
  const lights = devices.filter(isLight);
  const airs = devices.filter(isAir);
  const plugs = devices.filter(isPlug);
  el('dash-overview').replaceChildren(
    chip('在线设备', String(counts.online), `/ ${counts.total} 台`, devices, 'online'),
    chip('灯光', String(counts.lights), '台', lights, 'light'),
    chip('空调', String(counts.airs), '台', airs, 'air'),
    chip('插座', String(counts.plugs), '台', plugs, 'plug'),
    chip('监控', String(counts.monitors), '台', monitors, 'monitor'),
  );
}

async function loadDashboard(homeId) {
  const notice = el('dash-notice');
  if (!homeId) return;
  try {
    const [devices, monitors] = await Promise.all([
      invoke('mobile_devices', { homeId }),
      invoke('mobile_cameras', { homeId }),
    ]);
    renderOverview(devices, monitors);
    notice.classList.add('hidden');
  } catch (error) {
    notice.textContent = `看板加载失败：${error?.message || error}`;
    notice.classList.remove('hidden');
    renderOverview([], []);
  }
}

function isControlable(device) {
  return isLight(device) || isAir(device) || isPlug(device) || isCurtain(device);
}

function makeShortcutToggle(device, shortcut) {
  const toggle = document.createElement('span');
  // 先定好基础类名再同步开关态：直接赋值 className 会把前面加上的 is-on 一起清掉，
  // 结果读到的“开”永远被画成“关”。
  toggle.className = 'ctl-switch' + (device.online ? '' : ' is-locked');
  const sync = () => toggle.classList.toggle('is-on', shortcut.on === true);
  sync();
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-checked', String(shortcut.on === true));
  toggle.tabIndex = 0;
  const knob = document.createElement('span');
  knob.className = 'knob';
  toggle.append(knob);
  toggle.addEventListener('click', async (event) => {
    event.stopPropagation();
    if (!device.online || toggle.classList.contains('is-busy')) return;
    const next = !toggle.classList.contains('is-on');
    toggle.classList.add('is-busy');
    try {
      await invoke('mobile_set_property', {
        homeId: currentHomeId,
        did: device.did,
        siid: shortcut.siid,
        piid: shortcut.piid,
        value: next,
      });
      shortcut.on = next;
      sync();
      toggle.setAttribute('aria-checked', String(next));
    } catch (error) {
      panelStatus(`操作失败：${error?.message || error}`);
    } finally {
      toggle.classList.remove('is-busy');
    }
  });
  return toggle;
}

function sheetRow(device, kind, shortcutMap) {
  const row = document.createElement('div');
  row.className = 'sheet-row';
  row.dataset.online = device.online ? 'true' : 'false';
  const dot = document.createElement('span');
  dot.className = 'sheet-dot';
  const main = document.createElement('div');
  main.className = 'sheet-main';
  const name = document.createElement('span');
  name.className = 'sheet-name';
  name.textContent = device.name || device.model;
  const meta = document.createElement('span');
  meta.className = 'sheet-meta';
  meta.textContent = [device.roomName, device.model].filter(Boolean).join(' · ');
  main.append(name, meta);
  const state = document.createElement('span');
  state.className = 'sheet-state';
  state.textContent = device.online ? '在线' : '离线';

  const shortcut = shortcutMap?.get(device.did);
  if (shortcut && shortcut.writable && shortcut.on !== null && shortcut.on !== undefined) {
    row.append(dot, main, makeShortcutToggle(device, shortcut));
  } else if (shortcut) {
    // 读不到当前值就只显示状态文字，不要把“未知”画成一个关着的开关。
    state.textContent = shortcut.on === true ? '开' : shortcut.on === false ? '关' : '状态未知';
    row.append(dot, main, state);
  } else {
    row.append(dot, main, state);
  }
  const tappable = kind !== 'monitor' && isControlable(device);
  if (tappable) {
    row.classList.add('is-tappable');
    row.addEventListener('click', () => openPanel(device));
  }
  return row;
}

/// 打开设备清单。kind='online' 时多一条在线/离线勾选；可控制设备行可点进详情面板。
async function loadShortcutMap(devices) {
  const map = new Map();
  if (!devices.length) return map;
  try {
    const list = await invoke('mobile_shortcuts', {
      homeId: currentHomeId,
      dids: devices.map((device) => device.did),
    });
    for (const item of list) map.set(item.did, item);
  } catch {
    /* 拉不到主开关状态就退回普通清单行，不影响打开详情。 */
  }
  return map;
}

function openSheet(title, devices, kind) {
  el('sheet-title').textContent = title;
  const list = el('sheet-list');
  const count = el('sheet-count');
  const filterBar = el('sheet-filter');
  filterBar.replaceChildren();
  // 先按设备清单把弹层画出来，开关状态随后补：之前等整批云端读返回才显示，
  // 点一下卡片要等好几秒。
  let shortcutMap = new Map();
  let visible = devices;

  // 排序：正在开启的设备排最前，其次在线，离线和读不到状态的沉到最后。
  const rowRank = (device) => {
    const shortcut = shortcutMap.get(device.did);
    if (shortcut && shortcut.on === true) return 0;
    if (device.online) return 1;
    return 2;
  };

  const draw = (next) => {
    visible = next;
    const ordered = [...visible].sort((a, b) => rowRank(a) - rowRank(b));
    list.replaceChildren(...ordered.map((device) => sheetRow(device, kind, shortcutMap)));
    count.textContent = `${visible.length} / ${devices.length} 台`;
    if (!devices.length) {
      const empty = document.createElement('p');
      empty.className = 'sheet-empty';
      empty.textContent = '这个分类下暂时没有设备。';
      list.append(empty);
    } else if (!visible.length) {
      const empty = document.createElement('p');
      empty.className = 'sheet-empty';
      empty.textContent = '没有符合当前筛选条件的设备。';
      list.append(empty);
    }
  };

  if (kind === 'online') {
    const show = { online: true, offline: true };
    const makeToggle = (key, label, total) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'sheet-filter-item';
      item.setAttribute('role', 'checkbox');
      const sync = () => {
        item.classList.toggle('is-checked', show[key]);
        item.setAttribute('aria-checked', String(show[key]));
        item.textContent = `${show[key] ? '✓ ' : ''}${label} ${total}`;
      };
      item.addEventListener('click', () => {
        show[key] = !show[key];
        sync();
        draw(devices.filter((device) => (device.online ? show.online : show.offline)));
      });
      sync();
      return item;
    };
    filterBar.classList.remove('hidden');
    filterBar.append(
      makeToggle('online', '在线', devices.filter((device) => device.online).length),
      makeToggle('offline', '离线', devices.filter((device) => !device.online).length),
    );
  } else {
    filterBar.classList.add('hidden');
  }

  draw(devices);
  el('sheet').classList.remove('hidden');
  // 开关状态异步补，回来后再按当前筛选重画一次。
  void loadShortcutMap(devices).then((map) => {
    if (!map.size) return;
    shortcutMap = map;
    if (el('sheet').classList.contains('hidden')) return;
    draw(visible);
  });
}

function closeSheet() {
  el('sheet').classList.add('hidden');
}

let panelDevice = null;

function panelStatus(message) {
  const status = el('panel-status');
  if (message) {
    status.textContent = message;
    status.classList.remove('hidden');
  } else {
    status.classList.add('hidden');
  }
}

function isChinese(text) {
  return /[\u3400-\u9fff]/.test(text || '');
}

/// 只读信息一律折叠起来：面板首屏只放能下发的控件，避免刷一屏协议字段。
const READONLY_SERVICES = new Set(['device-information']);

function propertyLabel(property) {
  return devicePropertyLabel(property);
}

function choiceLabel(option) {
  return deviceChoiceLabel(String(option.description ?? option.value), undefined);
}

function formatValue(property) {
  if (property.value === null || property.value === undefined) return '—';
  if (typeof property.value === 'boolean') return property.value ? '开' : '关';
  const unit = deviceUnit(property.unit);
  if (property.value_list && property.value_list.length) {
    const hit = property.value_list.find((option) => String(option.value) === String(property.value));
    if (hit) return choiceLabel(hit);
  }
  return `${property.value}${unit ? ` ${unit}` : ''}`;
}

function readonlyRow(property) {
  const row = document.createElement('div');
  row.className = 'ctl-row';
  const label = document.createElement('span');
  label.className = 'ctl-label';
  label.textContent = propertyLabel(property);
  const value = document.createElement('span');
  value.className = 'ctl-value ctl-readonly';
  value.textContent = formatValue(property);
  row.append(label, value);
  return row;
}

function renderProperty(device, property) {
  const writable = (property.access || []).includes('write');
  if (!writable) return readonlyRow(property);

  const row = document.createElement('div');
  row.className = 'ctl-row';
  const label = document.createElement('span');
  label.className = 'ctl-label';
  label.textContent = propertyLabel(property);

  const invokeSet = (value) => invoke('mobile_set_property', {
    homeId: currentHomeId,
    did: device.did,
    siid: property.siid,
    piid: property.piid,
    value,
  });

  if (property.format === 'bool') {
    const on = property.value === true;
    const toggle = document.createElement('span');
    toggle.className = 'ctl-switch' + (on ? ' is-on' : '') + (device.online ? '' : ' is-locked');
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-checked', String(on));
    toggle.tabIndex = 0;
    const knob = document.createElement('span');
    knob.className = 'knob';
    toggle.append(knob);
    toggle.addEventListener('click', async () => {
      if (toggle.classList.contains('is-busy')) return;
      const next = !on;
      toggle.classList.add('is-busy');
      try {
        await invokeSet(next);
        property.value = next;
        toggle.classList.toggle('is-on', next);
        toggle.setAttribute('aria-checked', String(next));
      } catch (error) {
        panelStatus(`操作失败：${error?.message || error}`);
      } finally {
        toggle.classList.remove('is-busy');
      }
    });
    row.append(label, toggle);
    return row;
  }

  if (property.value_list && property.value_list.length) {
    const seg = document.createElement('div');
    seg.className = 'ctl-seg';
    for (const opt of property.value_list) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'ctl-seg-item' + (String(opt.value) === String(property.value) ? ' is-on' : '');
      item.textContent = choiceLabel(opt);
      item.disabled = !device.online;
      item.addEventListener('click', async () => {
        try {
          await invokeSet(opt.value);
          property.value = opt.value;
          seg.querySelectorAll('.ctl-seg-item').forEach((node) => node.classList.remove('is-on'));
          item.classList.add('is-on');
        } catch (error) {
          panelStatus(`操作失败：${error?.message || error}`);
        }
      });
      seg.append(item);
    }
    row.append(label, seg);
    return row;
  }

  if (property.value_range && property.value_range.length >= 2) {
    const [min, max, step] = property.value_range;
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'ctl-slider';
    slider.min = min;
    slider.max = max;
    if (step) slider.step = step;
    const current = Number(property.value);
    slider.value = Number.isFinite(current) ? current : min;
    slider.disabled = !device.online;
    const value = document.createElement('span');
    value.className = 'ctl-value';
    value.textContent = formatValue(property);
    slider.addEventListener('change', async () => {
      const next = Number(slider.value);
      slider.disabled = true;
      try {
        await invokeSet(next);
        property.value = next;
        value.textContent = formatValue(property);
      } catch (error) {
        panelStatus(`操作失败：${error?.message || error}`);
      } finally {
        slider.disabled = !device.online;
      }
    });
    row.append(label, slider, value);
    return row;
  }

  // 可写但没有值域/枚举（如颜色 RGB）：按只读展示，避免误下发非法值。
  return readonlyRow(property);
}

function renderPanel(panel) {
  const body = el('panel-body');
  body.replaceChildren();
  const readonly = [];

  for (const service of panel.services || []) {
    if (READONLY_SERVICES.has(service.name)) {
      for (const property of service.properties || []) {
        if (!property.unsupported_reason) readonly.push(property);
      }
      continue;
    }
    const controls = [];
    for (const property of service.properties || []) {
      if (property.unsupported_reason) continue;
      if (!(property.access || []).includes('write')) {
        readonly.push(property);
        continue;
      }
      controls.push(renderProperty(panelDevice, property));
    }
    for (const action of service.actions || []) {
      if (action.unsupported_reason) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ctl-action';
      btn.textContent = isChinese(action.description) ? action.description : (action.description || action.name);
      btn.disabled = !panelDevice?.online;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await invoke('mobile_run_action', {
            homeId: currentHomeId,
            did: panelDevice.did,
            siid: action.siid,
            aiid: action.aiid,
            inputs: [],
          });
        } catch (error) {
          panelStatus(`动作失败：${error?.message || error}`);
        } finally {
          btn.disabled = !panelDevice?.online;
        }
      });
      controls.push(btn);
    }
    if (!controls.length) continue;
    const serviceNode = document.createElement('div');
    serviceNode.className = 'ctl-service';
    const title = document.createElement('p');
    title.className = 'ctl-service-title';
    title.textContent = deviceServiceLabel(service);
    serviceNode.append(title, ...controls);
    body.append(serviceNode);
  }

  if (readonly.length) {
    const more = document.createElement('details');
    more.className = 'ctl-more';
    const summary = document.createElement('summary');
    summary.textContent = `只读信息（${readonly.length} 项）`;
    more.append(summary, ...readonly.map(readonlyRow));
    body.append(more);
  }

  if (!body.children.length) {
    const empty = document.createElement('p');
    empty.className = 'sheet-empty';
    empty.textContent = '该设备暂无可下发的控制项。';
    body.append(empty);
  }
}

async function openPanel(device) {
  panelDevice = device;
  el('panel-title').textContent = device.name || device.model;
  panelStatus('');
  const body = el('panel-body');
  body.replaceChildren();
  const loading = document.createElement('p');
  loading.className = 'sheet-empty';
  loading.textContent = '正在加载控制面板…';
  body.append(loading);
  el('panel').classList.remove('hidden');
  if (!device.online) {
    panelStatus('设备离线，当前状态可能不是最新；控制项不一定可下发。');
  }
  try {
    const panel = await invoke('mobile_panel', { homeId: currentHomeId, did: device.did });
    renderPanel(panel);
  } catch (error) {
    body.replaceChildren();
    panelStatus(`控制面板加载失败：${error?.message || error}`);
  }
}

function closePanel() {
  el('panel').classList.add('hidden');
  panelDevice = null;
}

el('panel-close').addEventListener('click', closePanel);
el('panel').addEventListener('click', (event) => {
  if (event.target === el('panel')) closePanel();
});

el('tab-wall').addEventListener('click', () => show('wall'));
el('tab-dash').addEventListener('click', () => {
  show('dash');
  void loadDashboard(currentHomeId);
});
el('dash-refresh').addEventListener('click', () => void loadDashboard(currentHomeId));
el('dash-home').addEventListener('change', (event) => {
  currentHomeId = event.target.value;
  el('home').value = currentHomeId;
  void loadDashboard(currentHomeId);
});
el('sheet-close').addEventListener('click', closeSheet);
el('sheet').addEventListener('click', (event) => {
  if (event.target === el('sheet')) closeSheet();
});

/* ---------- 分屏档位：4 / 9 / 16 / 25 / 36，排布与桌面端一致 ---------- */
function updatePresetBtn() {
  el('preset-btn').textContent = `${wallPreset} 路`;
}
function renderPresetOptions() {
  const list = el('preset-list');
  list.innerHTML = '';
  for (const preset of monitorPresets) {
    const { columns, rows } = monitorPresetGrid(preset);
    const option = document.createElement('button');
    option.type = 'button';
    option.className = 'preset-option' + (preset === wallPreset ? ' is-active' : '');
    const title = document.createElement('span');
    title.textContent = `${preset} 路`;
    const desc = document.createElement('span');
    desc.className = 'preset-grid-desc';
    desc.textContent = `${columns} × ${rows}`;
    option.append(title, desc);
    option.addEventListener('click', () => {
      setWallPreset(preset);
      updatePresetBtn();
      closePresetSheet();
      void loadHome(currentHomeId);
    });
    list.appendChild(option);
  }
}
function openPresetSheet() {
  renderPresetOptions();
  el('preset-sheet').classList.remove('hidden');
}
function closePresetSheet() {
  el('preset-sheet').classList.add('hidden');
}
el('preset-btn').addEventListener('click', openPresetSheet);
el('preset-close').addEventListener('click', closePresetSheet);
el('preset-sheet').addEventListener('click', (event) => {
  if (event.target === el('preset-sheet')) closePresetSheet();
});
updatePresetBtn();

/* ---------- 画面填充：铺满（裁边、格子间无缝）/ 完整（等比缩放、看全画面） ---------- */
const FILL_KEY = 'mijia.wall-fill.mobile';
let wallFill = localStorage.getItem(FILL_KEY) === 'contain' ? 'contain' : 'cover';
function applyFill() {
  el('grid').classList.toggle('fill-contain', wallFill === 'contain');
  el('fill-btn').textContent = wallFill === 'cover' ? '铺满' : '完整';
  try { localStorage.setItem(FILL_KEY, wallFill); } catch { /* 存储不可用时仅当次生效 */ }
}
el('fill-btn').addEventListener('click', () => {
  wallFill = wallFill === 'cover' ? 'contain' : 'cover';
  applyFill();
});
applyFill();

let loginTimer;
let loginDeadline = 0;
async function startLogin() {
  clearTimeout(loginTimer);
  el('login-status').textContent = '正在获取二维码…';
  try {
    const view = await invoke('mobile_start_login');
    el('qr').src = view.qrDataUrl;
    loginDeadline = Date.now() + Math.max(30, view.expiresAt * 1000 - Date.now() - 10000);
    el('login-status').textContent = '等待扫码…（在手机上确认后会自动进入）';
    pollLogin(view.attemptId);
  } catch (error) {
    el('login-status').textContent = `二维码获取失败：${error?.message || error}`;
    loginTimer = setTimeout(() => void startLogin(), 5000);
  }
}

async function pollLogin(attemptId) {
  if (loginDeadline && Date.now() > loginDeadline) {
    // 二维码寿命只剩十几秒时主动换一张，避免用户拿旧码去扫提示“已过期”。
    void startLogin();
    return;
  }
  try {
    const result = await invoke('mobile_poll_login', { attemptId });
    if (result.status === 'success') {
      el('login-status').textContent = '登录成功';
      await enterWall();
      return;
    }
    if (result.status === 'expired') {
      el('login-status').textContent = '二维码已过期，正在换新码…';
      loginTimer = setTimeout(() => void startLogin(), 800);
      return;
    }
    el('login-status').textContent = '等待扫码…（在手机上确认后会自动进入）';
    loginTimer = setTimeout(() => pollLogin(attemptId), 1200);
  } catch (error) {
    const message = String(error?.message || error);
    // 长轮询还没返回时重复请求会被判 busy，这不是失败。
    if (message.includes('正在确认扫码结果')) {
      loginTimer = setTimeout(() => pollLogin(attemptId), 600);
      return;
    }
    el('login-status').textContent = `确认失败：${message}（正在重试）`;
    loginTimer = setTimeout(() => pollLogin(attemptId), 2000);
  }
}

el('login-refresh').addEventListener('click', () => void startLogin());
el('reload').addEventListener('click', () => {
  const homeId = el('home').value;
  if (homeId) void loadHome(homeId);
});
el('home').addEventListener('change', (event) => void loadHome(event.target.value));
el('logout').addEventListener('click', async () => {
  wall.close();
  try {
    await invoke('mobile_logout');
  } catch {
    /* 退出登录失败时仍然回到扫码页 */
  }
  closeSheet();
  show('login');
  void startLogin();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) wall.pause(true);
  else wall.pause(false);
});

(async () => {
  if (nativeHevc) {
    try {
      await invoke('mobile_native_mode', { enabled: true });
    } catch (error) {
      console.warn('native video', error);
    }
  }
  const params = new URLSearchParams(location.search);
  const loginFlag = params.get('login');
  if (loginFlag) history.replaceState(null, '', location.pathname);

  // 每次进入软件后自动静默检查更新：不依赖登录态，发现新版本直接弹更新窗。
  setTimeout(() => void checkUpdate(true), 1500);

  if (loginFlag === 'data') {
    show('login');
    el('login-status').textContent = '正在完成登录…';
    try {
      await invoke('mobile_web_login_finish', { payload: params.get('d') || '' });
      show('wall');
      await enterWall();
    } catch (error) {
      el('login-status').textContent = `登录未完成：${error?.message || error}`;
    }
    return;
  }

  try {
    const session = await invoke('mobile_session');
    if (session.loggedIn) {
      show('wall');
      await enterWall();
      return;
    }
  } catch (error) {
    console.warn('session', error);
  }
  show('login');
  if (loginFlag === 'fail') {
    el('login-status').textContent = '上次登录没有完成，请重新扫码';
  }
  void startLogin();
})();

