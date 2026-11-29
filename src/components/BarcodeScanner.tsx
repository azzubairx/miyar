import { useEffect, useRef, useState } from 'react';
import { CloseIcon, FlashIcon, FocusIcon, ScanIcon, SwitchCameraIcon } from './Icons';
import CameraStageFocus from './CameraStageFocus';
import { useCamera } from '../lib/imaging/useCamera';
import type { BarcodeDecodeResult } from '../lib/imaging/types';
import type { BarcodeReader } from '../lib/imaging/barcode-scanner';

const DUPLICATE_WINDOW_MS = 2500;
const SCAN_INTERVAL_MS = 120;
const FOCUS_INTERVAL_MS = 4000;
const FOCUS_RECOVERY_MS = 6000;

export default function BarcodeScanner({
  onDecoded,
  onManual,
  onClose,
}: {
  onDecoded: (result: BarcodeDecodeResult) => void;
  onManual: () => void;
  onClose: () => void;
}) {
  const camera = useCamera('environment');
  const [status, setStatus] = useState('وجّه الباركود داخل الإطار وثبّت الهاتف');
  const [error, setError] = useState('');
  const [focusNote, setFocusNote] = useState('');
  const [starting, setStarting] = useState(true);
  const decodingRef = useRef(false);
  const lastRef = useRef<{ text: string; at: number } | null>(null);
  const onDecodedRef = useRef(onDecoded);
  const stopRef = useRef(camera.stop);
  onDecodedRef.current = onDecoded;
  stopRef.current = camera.stop;

  useEffect(() => {
    void camera.start().finally(() => setStarting(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    if (camera.state !== 'active') return;
    const video = camera.videoRef.current;
    if (!video) return;

    let cancelled = false;
    let frameHandle = 0;
    let timer = 0;
    let readerPromise: Promise<BarcodeReader> | null = null;
    let lastScan = 0;
    let lastFocus = 0;
    let lastDecode = performance.now();
    let lastRefocus = 0;

    const getReader = () => {
      if (!readerPromise) {
        readerPromise = import('../lib/imaging/barcode-scanner').then((module) =>
          module.createBarcodeReader(),
        );
      }
      return readerPromise;
    };

    const accept = (result: BarcodeDecodeResult) => {
      const now = Date.now();
      const last = lastRef.current;
      if (last && last.text === result.text && now - last.at <= DUPLICATE_WINDOW_MS) return;
      lastRef.current = { text: result.text, at: now };
      lastDecode = performance.now();
      setStatus(`تمت قراءة ${result.format}: ${result.text}`);
      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        navigator.vibrate(60);
      }
      stopRef.current();
      onDecodedRef.current(result);
    };

    const schedule = () => {
      if (cancelled) return;
      if (typeof video.requestVideoFrameCallback === 'function') {
        frameHandle = video.requestVideoFrameCallback(() => void tick());
      } else {
        timer = window.setTimeout(() => void tick(), 250);
      }
    };

    const tick = async () => {
      if (cancelled) return;
      const now = performance.now();
      if (now - lastFocus >= FOCUS_INTERVAL_MS) {
        lastFocus = now;
        void camera.ensureFocus();
      }

      // If the scanner has seen nothing for a while, force a real focus cycle.
      // This is what recovers a lens that is stuck out of focus; re-applying
      // continuous mode alone does not move it.
      if (now - lastDecode >= FOCUS_RECOVERY_MS && now - lastRefocus >= FOCUS_RECOVERY_MS) {
        lastRefocus = now;
        void camera.refocus();
      }

      if (
        video.readyState >= 2 &&
        !decodingRef.current &&
        now - lastScan >= SCAN_INTERVAL_MS
      ) {
        lastScan = now;
        decodingRef.current = true;
        try {
          const reader = await getReader();
          // Native BarcodeDetector reads the video element directly; the
          // ZXing fallback converts the current frame to ImageData itself.
          const result = await reader.decode(video);
          if (result && !cancelled) accept(result);
        } catch (caught) {
          if (!cancelled) setError((caught as Error).message);
        } finally {
          decodingRef.current = false;
        }
      }

      schedule();
    };

    schedule();
    return () => {
      cancelled = true;
      if (frameHandle && typeof video.cancelVideoFrameCallback === 'function') {
        video.cancelVideoFrameCallback(frameHandle);
      }
      if (timer) window.clearTimeout(timer);
    };
  }, [camera.state, camera.videoRef, camera.ensureFocus, camera.refocus]);

  const handleRefocus = async () => {
    const applied = await camera.refocus();
    setFocusNote(
      applied
        ? 'جارٍ إعادة ضبط التركيز…'
        : 'هذا المتصفح لا يسمح بالتحكم في التركيز. جرّب الابتعاد قليلًا أو استخدم كاميرا النظام.',
    );
    window.setTimeout(() => setFocusNote(''), 3500);
  };

  return (
    <div className="camera-panel barcode-scanner" role="dialog" aria-modal="true" aria-label="ماسح الباركود">
      <div className="camera-head">
        <div>
          <strong>مسح الباركود</strong>
          <p>EAN-13 · EAN-8 · UPC-A · UPC-E · GTIN-14</p>
        </div>
        <button type="button" className="icon-button" onClick={onClose} aria-label="إغلاق الماسح">
          <CloseIcon size={20} />
        </button>
      </div>

      <div className="camera-stage barcode-stage">
        <video
          ref={camera.videoRef}
          className={`camera-video ${camera.state === 'active' ? 'is-active' : ''}`}
          playsInline
          muted
          aria-label="بث الكاميرا لمسح الباركود"
        />
        <div className="barcode-guide" aria-hidden="true">
          <span className="barcode-laser" />
        </div>
        <CameraStageFocus
          focusAt={camera.focusAt}
          enabled={camera.state === 'active' && camera.focusSupported}
        />
        <button
          type="button"
          className="camera-focus-reset"
          onClick={() => void handleRefocus()}
          disabled={camera.state !== 'active'}
          aria-label="إعادة ضبط التركيز"
        >
          <FocusIcon size={16} />
          <span>تركيز</span>
        </button>

        {starting && camera.state !== 'error' && (
          <div className="camera-overlay">
            <span className="spinner" aria-hidden="true" />
            <p>جارٍ تشغيل الكاميرا…</p>
          </div>
        )}

        {camera.state === 'error' && (
          <div className="camera-overlay camera-overlay-error">
            <p>{camera.error}</p>
            <button type="button" className="button button-ghost button-small" onClick={() => camera.start()}>
              إعادة المحاولة
            </button>
          </div>
        )}
      </div>

      <p className="camera-guide-label">{status}</p>
      {camera.focusSupported && (
        <p className="camera-focus-hint">اضغط على أي نقطة في الصورة أو زر «تركيز» لإعادة الضبط</p>
      )}
      {focusNote && <p className="camera-focus-note">{focusNote}</p>}
      {error && <p className="camera-error">{error}</p>}

      <div className="camera-controls">
        <button
          type="button"
          className="camera-tool"
          onClick={() => camera.switchCamera()}
          disabled={camera.state !== 'active'}
        >
          <SwitchCameraIcon size={20} />
          <span>تبديل</span>
        </button>
        <button type="button" className="camera-shutter barcode-manual" onClick={onManual}>
          <ScanIcon size={24} />
        </button>
        <button
          type="button"
          className={`camera-tool ${camera.torchOn ? 'is-on' : ''}`}
          onClick={() => camera.toggleTorch()}
          disabled={!camera.torchSupported}
        >
          <FlashIcon size={20} />
          <span>فلاش</span>
        </button>
      </div>

      <div className="camera-footer">
        <button type="button" className="button button-ghost button-small" onClick={onManual}>
          إدخال الرقم يدويًا
        </button>
        <span className="camera-privacy">المسح يجري على جهازك، دون رفع الصور.</span>
      </div>
    </div>
  );
}
