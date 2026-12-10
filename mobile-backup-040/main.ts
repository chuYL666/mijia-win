// 安卓九宫格监控：登录 → 选家庭 → 九路实时预览。
// 数据流：前端定时拉取 Rust 会话里的 MPEG-TS 分片，喂给 mpegts.js 走 MSE 播放。
// @ts-nocheck
import { invoke } from '@tauri-apps/api/core';
import mpegts from 'mpegts.js';

const POLL_INTERVAL = 120;
const MAX_TILES = 9;
const APP_VERSION = '0.4.0';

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
  empty: el('empty'),
};

function show(name) {
  for (const key of Object.keys(screens)) {
    screens[key].classList.toggle('hidden', key !== name);
  }
}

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

const ALAW_SEG_END = [0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff, 0x1fff, 0x3fff, 0x7fff];

function alawEncode(sample) {
  let value = sample >> 3;
  let mask;
  if (value >= 0) mask = 0xd5;
  else {
    mask = 0x55;
    value = -value - 1;
  }
  let segment = 0;
  while (segment < 8 && value > ALAW_SEG_END[segment]) segment += 1;
  if (segment >= 8) return 0x7f ^ mask;
  let result = segment << 4;
  result |= segment < 2 ? (value >> 1) & 0x0f : (value >> segment) & 0x0f;
  return result ^ mask;
}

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
    this.queue = [];
    this.push = undefined;
    this.live = false;
    this.destroyed = false;
    this.audioMuted = true;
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
    bar.append(label, vu, hd, sound, mic);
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
    acts.append(rec, full);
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
    });

    this.root = root;
    this.video = video;
    this.stateNode = state;
    this.stateTextNode = stateText;
    this.retryNode = retry;
    this.player = this.buildPlayer();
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
      this.setState('error', '画面中断，正在重连');
      console.warn('mpegts', type, detail);
    });
    player.attachMediaElement(this.video);
    player.load();
    player.play().catch(() => {});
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
      this.rebuildTimes = [];
      this.rebuildTimes.push(now);
    }
    this.lastRebuildAt = now;
    this.pendingRebuild = false;
    try {
      this.player.pause();
      this.player.unload();
      this.player.detachMediaElement();
      this.player.destroy();
    } catch {
      /* 播放器可能已经释放 */
    }
    this.push = undefined;
    this.queue = [];
    this.waitingKeyframe = true;
    const previous = this.video;
    const video = this.makeVideoElement();
    previous.replaceWith(video);
    this.video = video;
    try {
      previous.pause();
      previous.removeAttribute('src');
      previous.load();
    } catch {
      /* 旧节点可能已经被 WebView 回收 */
    }
    this.player = this.buildPlayer();
  }

  feed(buffer, revision, keyframe) {
    if (this.destroyed || this.feedSuspended) return;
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
      this.rebuildPlayer();
      if (this.player === oldPlayer) {
        // 900ms 节流挡住了，保留 pending，下一帧再试。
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
  }

  setState(state, text) {
    if (this.destroyed) return;
    // 后端可能还认为这一路是 live，但本格已经因为反复重建/解码失败主动停喂。
    // 这时不能被下一轮 live 状态把黑屏和重试按钮盖掉。
    if (state === 'live' && this.feedSuspended) {
      this.live = false;
      this.root.classList.remove('live');
      this.root.classList.add('error');
      return;
    }
    const wasLive = this.live;
    this.stateName = state;
    this.live = state === 'live';
    this.root.classList.toggle('live', this.live);
    this.root.classList.toggle('error', state === 'error');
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
    // 旧解码器先不要再喂，等重连命令成功后整只播放器换新。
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
    box.replaceChildren();
    const head = document.createElement('div');
    head.className = 'clip-head';
    const title = document.createElement('span');
    title.textContent = '存储卡录像';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'clip-back';
    back.textContent = '返回直播';
    back.addEventListener('click', (event) => {
      event.stopPropagation();
      void this.togglePlayback();
    });
    head.append(title, back);
    const list = document.createElement('div');
    list.className = 'clip-list';
    // 全部列出来，靠列表自己限高滚动：一次刚好看到 5 条，又能上下翻更早的时间段。
    for (const clip of clips.slice(-120).reverse()) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'clip';
      const time = new Date(clip.start * 1000);
      const two = (value) => String(value).padStart(2, '0');
      item.textContent = `${two(time.getMonth() + 1)}-${two(time.getDate())} ${two(time.getHours())}:${two(time.getMinutes())} · ${Math.max(1, Math.round((clip.duration || 60) / 60))}分`;
      item.addEventListener('click', (event) => {
        event.stopPropagation();
        for (const other of list.children) other.classList.remove('on');
        item.classList.add('on');
        void this.startPlayback(clip);
      });
      list.append(item);
    }
    box.append(head, list);
    box.classList.remove('hidden');
    this.root.classList.add('clips-open');
  }

  async startPlayback(clip) {
    if (!this.playHook) return;
    try {
      await this.playHook(clip);
      this.playbackMode = true;
      if (this.recNode) {
        this.recNode.textContent = '直播';
        this.recNode.classList.add('on');
      }
      // 面板保持打开：回放中可以直接点另一段换时间，不必先退出回放。
      this.clipsNode.classList.remove('hidden');
      // 不再在这里立刻 rebuildPlayer：旧直播画面先留在屏幕上，
      // feed() 收到新 streamRevision 的关键帧后才换播放器。这样进回放不会先黑几秒，
      // 换下一段回放也不会黑一下。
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
  }

  stopTalk() {
    if (!this.talking) return;
    this.talking = false;
    if (this.micNode) this.micNode.classList.remove('on');
    if (this.talkHook) this.talkHook(false);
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
    }
    this.paintSound();
    if (this.audioHook) this.audioHook(!this.audioMuted);
  }

  /// 顶部条上的声音状态：显示后端推下来的真实编码，便于确认音频到底有没有到。
  paintSound() {
    if (!this.soundNode) return;
    this.soundNode.classList.toggle('on', !this.audioMuted);
    this.soundNode.setAttribute('aria-label', this.audioMuted ? '打开声音' : '关闭声音');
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
    this.audioGain.gain.value = this.audioMuted ? 0 : 1;
    this.audioGain.connect(this.audioCtx.destination);
    this.audioNext = 0;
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
    if (this.audioMuted || !this.audioCtx || !bytes.length) return;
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
      this.player.pause();
      this.player.unload();
      this.player.detachMediaElement();
      this.player.destroy();
    } catch {
      /* 已经释放过的播放器不再二次处理 */
    }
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
    // 安卓 11 的系统 WebView 可能还不支持 CSS aspect-ratio；这里用宽度算一次
    // 4:3 高度，保证老设备上格子不会塌成一条黑边。
    window.addEventListener('resize', () => this.layoutTiles());
  }

  layoutTiles() {
    for (const tile of this.tiles.values()) {
      const root = tile.root;
      if (root.classList.contains('expanded') || root.classList.contains('theater')) {
        root.style.height = '';
        continue;
      }
      const width = root.getBoundingClientRect().width;
      if (width > 0) root.style.height = `${Math.round(width * 0.75)}px`;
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
            channel: clip.channel,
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
    try {
      await invoke('mobile_monitor_quality', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
        did,
        quality,
      });
      // 摄像头要在下一个关键帧才带出新 SPS；只 unload/load 不会重置 MSE，
      // 必须整个重建播放器，否则分辨率看起来一直没变。
      setTimeout(() => {
        for (const tile of this.tilesOf(did)) tile.rebuildPlayer();
      }, 1500);
    } catch (error) {
      this.hooks.hint(`清晰度切换失败：${error?.message || error}`);
    }
  }

  async setTalk(did, enabled) {
    if (!this.id) return;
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
      for (const tile of this.tilesOf(did)) tile.stopTalk();
    }
  }

  async startMic(did) {
    this.stopMic();
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('系统未授予麦克风权限，请在设置里允许录音');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      if (ctx.state === 'suspended') await ctx.resume();
      const source = ctx.createMediaStreamSource(stream);
      // 用 0 增益的节点做「哑负载」：采集必须有下游节点才会跑，
      // 但绝对不能直连扬声器，否则就是自激啸叫，部分机型会直接把音频服务带崩。
      const sink = ctx.createGain();
      sink.gain.value = 0;
      const processor = ctx.createScriptProcessor(2048, 1, 1);
      const ratio = ctx.sampleRate / 8000;
      let sending = false;
      processor.onaudioprocess = (event) => {
        if (sending) return;
        const input = event.inputBuffer.getChannelData(0);
        const out = new Uint8Array(Math.floor(input.length / ratio));
        for (let i = 0; i < out.length; i += 1) {
          const sample = input[Math.floor(i * ratio)] || 0;
          const s16 = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
          out[i] = alawEncode(s16);
        }
        if (!out.length) return;
        sending = true;
        invoke('mobile_monitor_mic', {
          homeId: this.homeId,
          generation: this.generation,
          id: this.id,
          did,
          packet: bytesToBase64(out),
        })
          .catch(() => {})
          .finally(() => {
            sending = false;
          });
      };
      source.connect(processor);
      processor.connect(sink);
      sink.connect(ctx.destination);
      this.mic = { stream, ctx, source, processor };
      this.hooks.hint('对讲已开启，对着手机说话');
    } catch (error) {
      this.hooks.hint(`麦克风不可用：${error?.message || error}`);
      for (const tile of this.tilesOf(did)) tile.stopTalk();
      throw error;
    }
  }

  stopMic() {
    if (!this.mic) return;
    try {
      this.mic.processor.disconnect();
      this.mic.source.disconnect();
      for (const track of this.mic.stream.getTracks()) track.stop();
      void this.mic.ctx.close();
    } catch {
      /* 已经释放 */
    }
    this.mic = undefined;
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
            else tile.feed(base64ToBuffer(event.data), event.streamRevision, event.keyframe);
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
let updateChecked = false;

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

async function installPendingUpdate() {
  if (!pendingUpdate) return;
  const status = el('update-status');
  const button = el('update-install');
  button.disabled = true;
  status.textContent = '正在下载安装包…';
  try {
    const path = await invoke('mobile_download_update', {
      url: pendingUpdate.apkUrl,
      expectedSha256: pendingUpdate.sha256 || null,
    });
    status.textContent = '下载完成，正在打开安装器…';
    await invoke('mobile_install_update', { path });
    status.textContent = '如果没弹出安装界面，请在系统设置里允许“安装未知应用”后，再点一次“下载并安装”。';
  } catch (error) {
    status.textContent = `更新失败：${error?.message || error}`;
  } finally {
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
  const select = el('home');
  select.replaceChildren(
    ...homes.map((home) => {
      const option = document.createElement('option');
      option.value = home.id;
      option.textContent = home.name;
      return option;
    }),
  );
  show('wall');
  await loadHome(homes[0].id);
}

async function loadHome(homeId) {
  wall.close();
  const devices = await invoke('mobile_cameras', { homeId });
  const online = devices.filter((device) => device.online);
  const chosen = (online.length ? online : devices).slice(0, MAX_TILES);
  if (!chosen.length) {
    show('empty');
    return;
  }
  wall.prepare(chosen);
  el('grid').style.gridTemplateColumns = `repeat(${chosen.length > 6 ? 3 : 2}, 1fr)`;
  for (const device of chosen) {
    wall.ensureTile(device.did, 0);
  }
  await wall.open(homeId, chosen);
  if (!updateChecked) {
    updateChecked = true;
    setTimeout(() => void checkUpdate(true), 2000);
  }
}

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
  show('login');
  void startLogin();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) wall.pause(true);
  else wall.pause(false);
});

(async () => {
  const params = new URLSearchParams(location.search);
  const loginFlag = params.get('login');
  if (loginFlag) history.replaceState(null, '', location.pathname);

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

