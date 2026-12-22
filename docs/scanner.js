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

/** onCodes получает все коды, стабильно видимые в кадре. */
export async function startScanner(video, onCodes, onError) {
  if (!navigator.mediaDevices?.getUserMedia) throw new DOMException('', 'NotSupportedError');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
  });
  const track = stream.getVideoTracks()[0];
  let stopped = false;
  let paused = false;
  let seen = new Map();
  let since = 0;

  const stop = () => { stopped = true; stream.getTracks().forEach((t) => t.stop()); video.srcObject = null; };
  video.srcObject = stream;
  try { await video.play(); } catch (e) { stop(); throw e; }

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
    const results = await ZXingWASM.readBarcodes(ctx.getImageData(0, 0, w, h), {
      formats: FORMATS, tryHarder: true, maxNumberOfSymbols: 12,
    });
    if (stopped || paused) return;
    const now = performance.now();
    for (const r of results) {
      if (r.isValid && r.text.trim().length >= 4) seen.set(r.text, (seen.get(r.text) ?? 0) + 1);
    }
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
    hasTorch: !!track.getCapabilities?.().torch,
    torch: (on) => track.applyConstraints({ advanced: [{ torch: on }] }),
  };
}
