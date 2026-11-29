import { useEffect, useRef, useState } from 'react';

interface FocusRing {
  key: number;
  x: number;
  y: number;
}

/**
 * Transparent layer over the camera preview that turns a tap into a focus
 * point. It renders a short-lived ring only when the camera reports real focus
 * support, so a tap never pretends to focus a fixed-focus device.
 */
export default function CameraStageFocus({
  focusAt,
  enabled,
}: {
  focusAt: (x: number, y: number) => Promise<boolean>;
  enabled: boolean;
}) {
  const [ring, setRing] = useState<FocusRing | null>(null);
  const timerRef = useRef(0);

  useEffect(
    () => () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    },
    [],
  );

  if (!enabled) return null;

  const handlePointerDown = async (event: React.PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    const applied = await focusAt(x, y);
    if (!applied) return;
    setRing({
      key: Date.now(),
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    });
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setRing(null), 900);
  };

  return (
    <div
      className="camera-focus-layer"
      onPointerDown={(event) => void handlePointerDown(event)}
      aria-hidden="true"
    >
      {ring && (
        <span
          key={ring.key}
          className="camera-focus-ring"
          style={{ left: `${ring.x}px`, top: `${ring.y}px` }}
        />
      )}
    </div>
  );
}
