import { useCallback, useEffect, useRef, useState } from 'react';
import type { CameraState } from './types';

export type CameraFacing = 'environment' | 'user';

export interface CameraFocusPoint {
  x: number;
  y: number;
}

interface ExtendedCapabilities extends MediaTrackCapabilities {
  focusMode?: string[];
  torch?: boolean;
}

interface UseCameraResult {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  state: CameraState;
  error: string;
  facing: CameraFacing;
  ready: boolean;
  torchSupported: boolean;
  torchOn: boolean;
  focusSupported: boolean;
  start: (facing?: CameraFacing) => Promise<void>;
  stop: () => void;
  switchCamera: () => Promise<void>;
  toggleTorch: () => Promise<void>;
  focusAt: (x: number, y: number) => Promise<boolean>;
  refocus: (point?: CameraFocusPoint) => Promise<boolean>;
  ensureFocus: () => Promise<void>;
}

interface WakeLockSentinelLike {
  release: () => Promise<void>;
}

interface WakeLockNavigator {
  wakeLock?: {
    request: (type: 'screen') => Promise<WakeLockSentinelLike>;
  };
}

export function describeCameraError(error: unknown): string {
  const name = (error as { name?: string } | null)?.name ?? '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'لم يُسمح باستخدام الكاميرا. يمكنك السماح بها من إعدادات المتصفح، أو استخدام «اختيار من المعرض» بدلًا منها.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'لم نجد كاميرا متاحة على هذا الجهاز. استخدم «اختيار من المعرض» بدلًا منها.';
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return 'الكاميرا مشغولة بتطبيق آخر. أغلق التطبيق الآخر ثم أعد المحاولة، أو استخدم صورة من المعرض.';
  }
  return 'تعذّر تشغيل الكاميرا. يمكنك استخدام «اختيار من المعرض» أو الإدخال اليدوي.';
}

/**
 * Chooses the best focus mode the device actually advertises. Continuous
 * autofocus is preferred; single-shot/manual are used only when that is all
 * the camera exposes.
 */
export function preferredFocusMode(modes: string[] | undefined): string | null {
  if (!modes || modes.length === 0) return null;
  if (modes.includes('continuous')) return 'continuous';
  if (modes.includes('single-shot')) return 'single-shot';
  if (modes.includes('manual')) return 'manual';
  return null;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function readCapabilities(track: MediaStreamTrack): ExtendedCapabilities | undefined {
  try {
    return track.getCapabilities?.() as ExtendedCapabilities;
  } catch {
    return undefined;
  }
}

/**
 * Applies a focus mode. The basic constraint is tried first because some
 * browsers honour `focusMode` only there; `advanced` is the fallback. A focus
 * point is always best-effort and never blocks the mode itself, since
 * `pointsOfInterest` is the least-supported part of the Image Capture API.
 */
async function applyFocus(
  track: MediaStreamTrack,
  mode: string,
  point?: CameraFocusPoint,
): Promise<boolean> {
  let modeApplied = false;
  try {
    await track.applyConstraints({ focusMode: mode } as unknown as MediaTrackConstraints);
    modeApplied = true;
  } catch {
    try {
      await track.applyConstraints({
        advanced: [{ focusMode: mode } as MediaTrackConstraintSet],
      });
      modeApplied = true;
    } catch {
      modeApplied = false;
    }
  }

  if (modeApplied && point) {
    try {
      await track.applyConstraints({
        advanced: [{ pointsOfInterest: [point] } as MediaTrackConstraintSet],
      });
    } catch {
      /* Point focus is unavailable; the mode still changed. */
    }
  }

  return modeApplied;
}

function stopStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) track.stop();
}

/**
 * Manages a single camera stream. The camera is only requested when `start` is
 * called from a user gesture; every stop path releases the tracks so the phone's
 * camera indicator turns off.
 *
 * Focus behaviour:
 * - requests continuous autofocus at start, because a fixed-focus stream makes
 *   barcodes and small label text unreadable at arm's length;
 * - exposes `refocus` for a forced focus cycle (single-shot, then continuous);
 * - exposes `focusAt` for tap-to-focus using pointsOfInterest where supported;
 * - exposes `ensureFocus` so a scanning loop can restore continuous autofocus
 *   after a single-shot lock or a device that silently drops it.
 */
export function useCamera(defaultFacing: CameraFacing = 'environment'): UseCameraResult {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const focusTimerRef = useRef(0);
  const refocusingRef = useRef(false);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const [state, setState] = useState<CameraState>('idle');
  const [error, setError] = useState('');
  const [facing, setFacing] = useState<CameraFacing>(defaultFacing);
  const [ready, setReady] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [focusSupported, setFocusSupported] = useState(false);

  const releaseWakeLock = useCallback(() => {
    const lock = wakeLockRef.current;
    wakeLockRef.current = null;
    if (lock) void lock.release().catch(() => undefined);
  }, []);

  const acquireWakeLock = useCallback(async () => {
    const wakeLock = (navigator as Navigator & WakeLockNavigator).wakeLock;
    if (!wakeLock?.request) return;
    try {
      wakeLockRef.current = await wakeLock.request('screen');
    } catch {
      /* Unsupported, blocked, or battery saver; scanning still works. */
    }
  }, []);

  const attach = useCallback(async (stream: MediaStream) => {
    const video = videoRef.current;
    if (!video) return;
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    try {
      await video.play();
    } catch {
      /* Autoplay can be rejected; the frame is still available. */
    }
    const track = stream.getVideoTracks()[0];
    const capabilities = track ? readCapabilities(track) : undefined;
    const mode = preferredFocusMode(capabilities?.focusMode);
    setTorchSupported(Boolean(capabilities?.torch));
    setFocusSupported(Boolean(mode));
    if (track && mode) {
      await applyFocus(track, mode);
      // A stream can start with the lens parked at infinity. One short
      // single-shot pass makes it acquire focus immediately, then continuous
      // autofocus takes over again.
      if (mode === 'continuous' && capabilities?.focusMode?.includes('single-shot')) {
        await applyFocus(track, 'single-shot', { x: 0.5, y: 0.5 });
        window.setTimeout(() => {
          void applyFocus(track, 'continuous');
        }, 1500);
      }
    }
    setReady(true);
    setState('active');
  }, []);

  const start = useCallback(
    async (nextFacing?: CameraFacing) => {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        setState('error');
        setError(
          'هذا المتصفح لا يدعم الوصول إلى الكاميرا. استخدم «اختيار من المعرض» أو متصفحًا حديثًا على الهاتف.',
        );
        return;
      }
      const target = nextFacing ?? facing;
      setState('starting');
      setError('');
      setReady(false);
      setFocusSupported(false);
      if (focusTimerRef.current) {
        window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = 0;
      }
      stopStream(streamRef.current);
      streamRef.current = null;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: target },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
            frameRate: { ideal: 30, max: 60 },
            // Best-effort: browsers that do not know focusMode ignore it.
            advanced: [{ focusMode: 'continuous' } as unknown as MediaTrackConstraintSet],
          } as MediaTrackConstraints,
        });
        streamRef.current = stream;
        setFacing(target);
        await attach(stream);
        await acquireWakeLock();
      } catch (caught) {
        setState('error');
        setError(describeCameraError(caught));
      }
    },
    [acquireWakeLock, attach, facing],
  );

  const stop = useCallback(() => {
    if (focusTimerRef.current) {
      window.clearTimeout(focusTimerRef.current);
      focusTimerRef.current = 0;
    }
    releaseWakeLock();
    stopStream(streamRef.current);
    streamRef.current = null;
    const video = videoRef.current;
    if (video) video.srcObject = null;
    setReady(false);
    setTorchOn(false);
    setTorchSupported(false);
    setFocusSupported(false);
    setState('idle');
  }, [releaseWakeLock]);

  const switchCamera = useCallback(async () => {
    const next: CameraFacing = facing === 'environment' ? 'user' : 'environment';
    await start(next);
  }, [facing, start]);

  const toggleTorch = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      setTorchSupported(false);
    }
  }, [torchOn]);

  /**
   * Forces a real focus cycle. Re-applying `continuous` on its own does not
   * make a stuck lens refocus, so a `single-shot` pass is used where the device
   * advertises it, then continuous autofocus is restored. Returns false when
   * the browser exposes no focus control at all (for example iOS Safari).
   */
  const refocus = useCallback(async (point?: CameraFocusPoint): Promise<boolean> => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || refocusingRef.current) return false;

    refocusingRef.current = true;
    try {
      const modes = readCapabilities(track)?.focusMode ?? [];
      const target = point
        ? { x: clamp01(point.x), y: clamp01(point.y) }
        : { x: 0.5, y: 0.5 };

      let applied = false;
      if (modes.includes('single-shot') || modes.length === 0) {
        applied = await applyFocus(track, 'single-shot', target);
      } else if (modes.includes('continuous')) {
        applied = await applyFocus(track, 'continuous', target);
      } else if (modes.includes('manual')) {
        applied = await applyFocus(track, 'manual', target);
      }
      if (!applied) return false;

      if (modes.includes('continuous')) {
        if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = window.setTimeout(() => {
          focusTimerRef.current = 0;
          void applyFocus(track, 'continuous');
        }, 1500);
      }
      return true;
    } finally {
      refocusingRef.current = false;
    }
  }, []);

  const focusAt = useCallback(
    (x: number, y: number) => refocus({ x, y }),
    [refocus],
  );

  const ensureFocus = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const modes = readCapabilities(track)?.focusMode;
    if (!modes || modes.length === 0) return;
    const mode = preferredFocusMode(modes);
    if (mode) await applyFocus(track, mode);
  }, []);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && streamRef.current) {
        void ensureFocus();
        void acquireWakeLock();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [acquireWakeLock, ensureFocus]);

  useEffect(() => () => stop(), [stop]);

  return {
    videoRef,
    state,
    error,
    facing,
    ready,
    torchSupported,
    torchOn,
    focusSupported,
    start,
    stop,
    switchCamera,
    toggleTorch,
    focusAt,
    refocus,
    ensureFocus,
  };
}
