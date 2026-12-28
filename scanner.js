'use strict';
/**
 * สแกนบาร์โค้ดด้วยกล้องโทรศัพท์ (ใช้กับหน้าขายสินค้า)
 *
 * - เบราว์เซอร์ที่มี BarcodeDetector ในตัว (Chrome บน Android) ใช้ตัวนั้น เร็วและไม่ต้องโหลดอะไรเพิ่ม
 * - ที่ไม่มี (Firefox, Safari) โหลดตัวถอดรหัส ZXing ที่แนบมาในโฟลเดอร์ vendor/ (โหลดเมื่อเปิดกล้องครั้งแรกเท่านั้น)
 * - ใช้ได้เฉพาะหน้าเว็บ https (เบราว์เซอร์บังคับสำหรับกล้อง)
 * - ภาพจากกล้องไม่ถูกส่งไปไหน ถอดรหัสในเครื่องเท่านั้น ส่งแต่ตัวเลขบาร์โค้ดที่อ่านได้
 */
(() => {
  const FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf', 'qr_code'];
  const ZXING_FORMATS = ['EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'CODE_128', 'CODE_39', 'ITF', 'QR_CODE'];

  /** กันอ่านซ้ำ: รหัสเดิมที่ยังอยู่หน้ากล้อง ไม่ถูกส่งซ้ำ จนกว่าจะเลื่อนออกไปเกิน holdMs */
  function makeGate(holdMs = 1500, now = () => Date.now()) {
    let last = '';
    let seenAt = 0;
    return (code) => {
      const t = now();
      const again = code === last && t - seenAt < holdMs;
      last = code;
      seenAt = t;
      return !again;
    };
  }

  /** วนอ่านภาพเป็นรอบ ๆ ห่างกัน intervalMs ไม่ซ้อนกัน ถ้ารอบก่อนยังไม่เสร็จ (ตัวอ่านที่ช้า) ก็ไม่เริ่มรอบใหม่ */
  function runLoop({ readCodes, onCode, gate, intervalMs = 150, setTimer = setTimeout, clearTimer = clearTimeout, onError = () => {} }) {
    let timer = null;
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      try {
        for (const raw of await readCodes()) {
          const code = String(raw || '').trim();
          if (code && gate(code)) onCode(code);
        }
      } catch (err) { onError(err); }
      if (!stopped) timer = setTimer(tick, intervalMs);
    };
    timer = setTimer(tick, 0);
    return { stop() { stopped = true; clearTimer(timer); } };
  }

  const messages = {
    NotAllowedError: 'ไม่ได้รับอนุญาตให้ใช้กล้อง กรุณาอนุญาตในการตั้งค่าเบราว์เซอร์ (แตะรูปกุญแจข้างที่อยู่เว็บ) แล้วลองใหม่',
    SecurityError: 'ไม่ได้รับอนุญาตให้ใช้กล้อง กรุณาอนุญาตในการตั้งค่าเบราว์เซอร์แล้วลองใหม่',
    NotFoundError: 'ไม่พบกล้องในเครื่องนี้',
    OverconstrainedError: 'ไม่พบกล้องที่ใช้ได้ในเครื่องนี้',
    NotReadableError: 'กล้องกำลังถูกใช้โดยแอปอื่น ปิดแอปนั้นแล้วลองใหม่',
    AbortError: 'เปิดกล้องไม่สำเร็จ กรุณาลองใหม่'
  };
  const explain = (err) => messages[err && err.name] || 'เปิดกล้องไม่สำเร็จ: ' + ((err && err.message) || 'ไม่ทราบสาเหตุ');

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (window.ZXing) return resolve();
      const el = document.createElement('script');
      el.src = src;
      el.onload = () => resolve();
      el.onerror = () => reject(new Error('โหลดตัวอ่านบาร์โค้ดไม่สำเร็จ ตรวจอินเทอร์เน็ตแล้วลองใหม่'));
      document.head.append(el);
    });
  }

  async function nativeDetector() {
    if (!('BarcodeDetector' in window)) return null;
    try {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      const formats = FORMATS.filter((f) => supported.includes(f));
      if (!formats.length) return null;
      const detector = new window.BarcodeDetector({ formats });
      return { name: 'native', read: async (video) => (await detector.detect(video)).map((b) => b.rawValue) };
    } catch { return null; }
  }

  async function zxingDetector(base) {
    await loadScript(base + 'vendor/zxing-library.min.js');
    const Z = window.ZXing;
    const hints = new Map();
    hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, ZXING_FORMATS.map((f) => Z.BarcodeFormat[f]));
    hints.set(Z.DecodeHintType.TRY_HARDER, true);
    const reader = new Z.MultiFormatReader();
    reader.setHints(hints);
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    return {
      name: 'zxing',
      read: async (video) => {
        const scale = Math.min(1, 960 / (video.videoWidth || 960));
        canvas.width = Math.max(1, Math.round((video.videoWidth || 640) * scale));
        canvas.height = Math.max(1, Math.round((video.videoHeight || 480) * scale));
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        try {
          return [reader.decode(new Z.BinaryBitmap(new Z.HybridBinarizer(new Z.HTMLCanvasElementLuminanceSource(canvas)))).getText()];
        } catch { return []; } // ไม่พบบาร์โค้ดในภาพนี้ ถือว่าปกติ
      }
    };
  }

  /** เปิดกล้องแล้วเริ่มสแกน คืนตัวควบคุม { stop, setTorch, hasTorch, detector } */
  async function start(video, onCode, options = {}) {
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('เบราว์เซอร์นี้ใช้กล้องไม่ได้ (ต้องเปิดผ่าน https และใช้เบราว์เซอร์รุ่นใหม่)');
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
    } catch (err) { throw new Error(explain(err)); }
    const release = () => { for (const track of stream.getTracks()) track.stop(); video.srcObject = null; };
    try {
      video.srcObject = stream;
      video.muted = true;
      video.setAttribute('playsinline', '');
      await video.play();
      const detector = (await nativeDetector()) || (await zxingDetector(options.base || ''));
      const track = stream.getVideoTracks()[0];
      const hasTorch = Boolean(track && track.getCapabilities && track.getCapabilities().torch);
      const loop = runLoop({
        readCodes: async () => (video.readyState >= 2 && video.videoWidth ? detector.read(video) : []),
        onCode, gate: makeGate(options.holdMs || 1500), intervalMs: options.intervalMs || 150,
        onError: (err) => { if (options.onError) options.onError(err); }
      });
      return {
        detector: detector.name, hasTorch,
        async setTorch(on) { if (hasTorch) await track.applyConstraints({ advanced: [{ torch: Boolean(on) }] }); },
        stop() { loop.stop(); release(); }
      };
    } catch (err) {
      release();
      throw new Error(messages[err && err.name] || (err && err.message) || explain(err));
    }
  }

  // เสียงสั้น ๆ กับการสั่น ให้รู้ว่าอ่านได้แล้ว (ต้องกดปุ่มเปิดกล้องก่อน เบราว์เซอร์จึงอนุญาตให้ส่งเสียง)
  let audio = null;
  function beep(ok = true) {
    try { if (navigator.vibrate) navigator.vibrate(ok ? 60 : [80, 60, 80]); } catch { /* ไม่รองรับก็ข้าม */ }
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = ok ? 880 : 220;
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start();
      osc.stop(audio.currentTime + (ok ? 0.12 : 0.25));
    } catch { /* ไม่มีเสียงก็ไม่เป็นไร */ }
  }

  window.WRBLScan = { start, beep, explain, FORMATS, _makeGate: makeGate, _runLoop: runLoop };
})();
