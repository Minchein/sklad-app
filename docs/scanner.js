// Камера и распознавание штрихкодов (ZXing, работает и без интернета).
/* global ZXingWASM */

// Только форматы, в которых пишут серийные номера. EAN/UPC (код модели в магазине)
// намеренно не читаются, чтобы не попасть в базу вместо серийного номера.
const FORMATS = ['Code128', 'Code39', 'Code93'];
const SETTLE_MS = 450; // ждём, пока распознаются все коды этикетки

ZXingWASM.prepareZXingModule({
  overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? new URL('vendor/zxing_reader.wasm', import.meta.url).href : prefix + path) },
});

export function cameraError(e) {
  if (e.name === 'NotAllowedError') return 'Нет доступа к камере. Разрешите его в настройках браузера для этого сайта.';
  if (e.name === 'NotFoundError') return 'Камера не найдена. Введите номер вручную.';
  if (e.name === 'NotReadableError') return 'Камера занята другим приложением.';
  return 'Не удалось включить камеру. Введите номер вручную.';
}

const READ_OPTIONS = { formats: FORMATS, tryHarder: true, maxNumberOfSymbols: 12 };
const textsOf = (results) => results.filter((r) => r.isValid && r.text.trim().length >= 4).map((r) => r.text);

/** Распознаёт коды на снимке, сделанном обычной камерой телефона. */
export async function readPhoto(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 3000 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return textsOf(await ZXingWASM.readBarcodes(ctx.getImageData(0, 0, canvas.width, canvas.height), READ_OPTIONS));
}

async function openCamera(deviceId) {
  const size = { width: { ideal: 1920 }, height: { ideal: 1080 } };
  if (deviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: false, video: { deviceId: { exact: deviceId }, ...size } });
    } catch (e) {
      if (e.name === 'NotAllowedError') throw e; // иначе камера сменила номер, берём обычную
    }
  }
  return navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, ...size } });
}

/** onCodes получает все коды, стабильно видимые в кадре. */
export async function startScanner(video, onCodes, onError, deviceId) {
  if (!navigator.mediaDevices?.getUserMedia) throw new DOMException('', 'NotSupportedError');
  const stream = await openCamera(deviceId);
  const track = stream.getVideoTracks()[0];
  let stopped = false;
  let paused = false;
  let seen = new Map();
  let since = 0;

  const stop = () => { stopped = true; stream.getTracks().forEach((t) => t.stop()); video.srcObject = null; };
  video.srcObject = stream;
  try { await video.play(); } catch (e) { stop(); throw e; }

  // applyConstraints заменяет прежние настройки, поэтому каждый раз передаём их все вместе.
  const caps = track.getCapabilities?.() ?? {};
  const focusModes = caps.focusMode ?? [];
  const tuning = {};
  const tune = (changes) => {
    Object.assign(tuning, changes);
    return track.applyConstraints({ advanced: [{ ...tuning }] });
  };
  const zooms = caps.zoom ? [1, 2, 3].filter((z) => z >= caps.zoom.min && z <= caps.zoom.max) : [];
  if (focusModes.includes('continuous')) tuning.focusMode = 'continuous';
  // С увеличением телефон держат дальше от этикетки, где камера способна навести резкость.
  if (zooms.includes(2)) tuning.zoom = 2;
  if (Object.keys(tuning).length) await tune({}).catch(console.warn);

  let focusTimer;
  async function focus() {
    if (!focusModes.includes('single-shot')) return;
    clearTimeout(focusTimer);
    await tune({ focusMode: 'single-shot' }).catch(console.warn);
    if (!focusModes.includes('continuous')) return;
    focusTimer = setTimeout(() => { if (!stopped) tune({ focusMode: 'continuous' }).catch(console.warn); }, 2500);
  }

  const cameras = (await navigator.mediaDevices.enumerateDevices().catch(() => []))
    .filter((d) => d.kind === 'videoinput' && d.deviceId && !/front|user|передн|фронт/i.test(d.label))
    .map((d) => d.deviceId);

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  async function scanFrame() {
    const { videoWidth: vw, videoHeight: vh, clientWidth: cw, clientHeight: ch } = video;
    if (!vw || !cw) return;
    // Читаем только то, что человек видит на экране (object-fit: cover обрезает края).
    const scale = Math.max(cw / vw, ch / vh);
    const w = Math.round(cw / scale), h = Math.round(ch / scale);
    canvas.width = w; canvas.height = h;
    ctx.drawImage(video, (vw - w) / 2, (vh - h) / 2, w, h, 0, 0, w, h);
    const results = await ZXingWASM.readBarcodes(ctx.getImageData(0, 0, w, h), READ_OPTIONS);
    if (stopped || paused) return;
    const now = performance.now();
    for (const text of textsOf(results)) seen.set(text, (seen.get(text) ?? 0) + 1);
    if (!seen.size) return;
    since ||= now;
    if (now - since < SETTLE_MS) return;
    const stable = [...seen].filter(([, hits]) => hits >= 2).map(([text]) => text);
    seen = new Map(); since = 0;
    if (stable.length) onCodes(stable);
  }

  (async () => {
    let failures = 0;
    while (!stopped) {
      try {
        if (!paused) await scanFrame();
        failures = 0;
      } catch (e) {
        console.error(e);
        if (++failures === 5) { onError('Не удалось запустить распознавание. Перезагрузите приложение.'); return; }
      }
      await new Promise((r) => setTimeout(r, 80));
    }
  })();

  return {
    stop,
    pause() { paused = true; },
    resume() { paused = false; seen = new Map(); since = 0; },
    focus,
    hasTorch: !!caps.torch,
    torch: (on) => tune({ torch: on }),
    zooms,
    get zoom() { return tuning.zoom ?? 1; },
    setZoom: (zoom) => tune({ zoom }),
    /** Следующая задняя камера или null, если она одна. */
    nextCamera: cameras.length > 1 ? cameras[(cameras.indexOf(track.getSettings().deviceId) + 1) % cameras.length] : null,
  };
}
