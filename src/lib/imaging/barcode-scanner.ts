import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import { OCR_ASSETS, ocrAssetUrl } from './assets';
import { formatFromDecoder, nativeFormatLabel } from './barcode-format';
import type { BarcodeDecodeResult } from './types';

const RETAIL_FORMATS = ['EAN13', 'EAN8', 'UPCA', 'UPCE', 'ITF14'] as const;

const NATIVE_FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'itf_14'] as const;

interface DetectedBarcode {
  rawValue: string;
  format: string;
}

interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<DetectedBarcode[]>;
}

interface BarcodeDetectorConstructor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}

let prepared = false;

function prepareScanner(): void {
  if (prepared) return;
  prepareZXingModule({
    overrides: {
      locateFile: (path: string) =>
        path.endsWith('.wasm') ? ocrAssetUrl(OCR_ASSETS.zxingReader) : path,
    },
  });
  prepared = true;
}

function detectorConstructor(): BarcodeDetectorConstructor | null {
  const candidate = (globalThis as { BarcodeDetector?: BarcodeDetectorConstructor }).BarcodeDetector;
  return typeof candidate === 'function' ? candidate : null;
}

/** Decodes a retail barcode from a file, blob or camera frame with ZXing-WASM. */
export async function decodeBarcodeFromImage(
  source: Blob | ImageData,
): Promise<BarcodeDecodeResult | null> {
  try {
    prepareScanner();
    const results = await readBarcodes(source, {
      formats: [...RETAIL_FORMATS],
      tryHarder: true,
      tryRotate: true,
      tryInvert: true,
      maxNumberOfSymbols: 3,
      returnErrors: false,
      textMode: 'Plain',
    });
    const valid = results.find((result) => result.isValid && result.text.trim());
    if (!valid) return null;
    return {
      text: valid.text.trim(),
      format: formatFromDecoder(valid.format) ?? nativeFormatLabel(valid.format),
      timestamp: Date.now(),
    };
  } catch (error) {
    throw new Error(
      `تعذّر تشغيل قارئ الباركود المحلي. تأكد من تحميل ملفات القارئ في أول استخدام. (${String(
        error,
      ).slice(0, 120)})`,
    );
  }
}

/** Grabs a downscaled frame from a video element for repeated scanning. */
export function videoFrameToImageData(
  video: HTMLVideoElement,
  maxWidth = 1280,
): ImageData | null {
  if (!video.videoWidth || !video.videoHeight) return null;
  const scale = Math.min(1, maxWidth / video.videoWidth);
  const width = Math.max(1, Math.round(video.videoWidth * scale));
  const height = Math.max(1, Math.round(video.videoHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(video, 0, 0, width, height);
  return context.getImageData(0, 0, width, height);
}

export interface BarcodeReader {
  engine: 'native' | 'zxing';
  decode(source: ImageData | Blob | HTMLVideoElement): Promise<BarcodeDecodeResult | null>;
}

/**
 * Builds the fastest available reader. Chromium exposes the native
 * BarcodeDetector, which decodes directly from the video element without a
 * canvas copy; other browsers use the bundled ZXing-WASM reader.
 */
export async function createBarcodeReader(): Promise<BarcodeReader> {
  const Detector = detectorConstructor();
  if (Detector) {
    try {
      const supported = Detector.getSupportedFormats
        ? await Detector.getSupportedFormats()
        : [...NATIVE_FORMATS];
      const formats = NATIVE_FORMATS.filter((format) => supported.includes(format));
      if (formats.length > 0) {
        const detector = new Detector({ formats });
        return {
          engine: 'native',
          async decode(source) {
            try {
              const found = await detector.detect(source);
              const valid = found.find((barcode) => barcode.rawValue?.trim());
              if (!valid) return null;
              return {
                text: valid.rawValue.trim(),
                format: nativeFormatLabel(valid.format),
                timestamp: Date.now(),
              };
            } catch {
              return decodeFromAnySource(source);
            }
          },
        };
      }
    } catch {
      /* Native detector unavailable or blocked; fall back to WASM. */
    }
  }

  return {
    engine: 'zxing',
    decode: (source) => decodeFromAnySource(source),
  };
}

function decodeFromAnySource(
  source: ImageData | Blob | HTMLVideoElement,
): Promise<BarcodeDecodeResult | null> {
  if (typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement) {
    const frame = videoFrameToImageData(source, 1280);
    if (!frame) return Promise.resolve(null);
    return decodeBarcodeFromImage(frame);
  }
  return decodeBarcodeFromImage(source as ImageData | Blob);
}
