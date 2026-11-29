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

interface ExtendedSettings extends MediaTrackSettings {
  focusMode?: string;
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

function readSettings(track: MediaStreamTrack): ExtendedSettings | undefined {
  try {
    return track.getSettings?.() as ExtendedSettings;
  } catch {
    return undefined;
  }
}

async function applyFocus(
  track: MediaStreamTrack,
  mode: string,
  point?: CameraFocusPoint,
): Promise<boolean> {
  const constraint: Record<string, unknown> = { focusMode: mode };
  if (point) constraint.pointsOfInterest = [point];
  try {
    await track.applyConstraints({
      advanced: [constraint as MediaTrackConstraintSet],
    });
    return true;
  } catch {
    return false;
  }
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
 * - exposes `focusAt` for tap-to-focus using pointsOfInterest where supported;
 * - exposes `ensureFocus` so a scanning loop can restore continuous autofocus
 *   after a single-shot lock or a device that silently drops it.
 */
export function useCamera(defaultFacing: CameraFacing = 'environment'): UseCameraResult {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const focusTimerRef = useRef(0);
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
    if (track && mode) await applyFocus(track, mode);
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

  const focusAt = useCallback(async (x: number, y: number): Promise<boolean> => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return false;
    const modes = readCapabilities(track)?.focusMode;
    if (!modes || modes.length === 0) return false;

    const point = { x: clamp01(x), y: clamp01(y) };
    let applied = false;
    if (modes.includes('single-shot')) {
      applied = await applyFocus(track, 'single-shot', point);
    } else if (modes.includes('manual')) {
      applied = await applyFocus(track, 'manual', point);
    } else if (modes.includes('continuous')) {
      applied = await applyFocus(track, 'continuous', point);
    }
    if (!applied) return false;

    if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = 0;
      void applyFocus(track, 'continuous');
    }, 1800);
    return true;
  }, []);

  const ensureFocus = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const settings = readSettings(track);
    // No reported mode means the platform manages focus itself; do not fight it.
    if (!settings?.focusMode || settings.focusMode === 'continuous') return;
    const mode = preferredFocusMode(readCapabilities(track)?.focusMode);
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
    ensureFocus,
  };
}
