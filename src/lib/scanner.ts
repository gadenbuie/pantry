import { isValidBarcode, normalizeBarcode } from './pantry.ts';

type DetectedCode = { rawValue: string };
type DetectorInstance = { detect(source: CanvasImageSource): Promise<DetectedCode[]> };
type DetectorConstructor = {
  new (options?: { formats?: string[] }): DetectorInstance;
  getSupportedFormats?: () => Promise<string[]>;
};

export type BarcodeDecoder = {
  kind: 'native' | 'zxing';
  decodeVideo: (video: HTMLVideoElement) => Promise<string | null>;
  decodeImage: (image: HTMLImageElement) => Promise<string | null>;
  dispose: () => void;
};

const RETAIL_FORMATS = ['ean_13', 'upc_a', 'ean_8'];

function drawVideoToCanvas(video: HTMLVideoElement, canvas: HTMLCanvasElement): boolean {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || video.readyState < 2) return false;
  const scale = Math.min(1, 1280 / vw);
  const width = Math.max(1, Math.round(vw * scale));
  const height = Math.max(1, Math.round(vh * scale));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return false;
  ctx.drawImage(video, 0, 0, width, height);
  return true;
}

function drawImageToCanvas(image: HTMLImageElement, maxDimension: number): HTMLCanvasElement | null {
  const sourceWidth = image.naturalWidth || image.width;
  const sourceHeight = image.naturalHeight || image.height;
  if (!sourceWidth || !sourceHeight) return null;
  const scale = Math.min(1, maxDimension / Math.max(sourceWidth, sourceHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(sourceWidth * scale);
  canvas.height = Math.round(sourceHeight * scale);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function createNativeDecoder(): Promise<BarcodeDecoder | null> {
  const isAndroidChromium = /Android/i.test(navigator.userAgent) && /Chrome|CriOS|EdgA|SamsungBrowser/i.test(navigator.userAgent);
  if (!isAndroidChromium || !('BarcodeDetector' in globalThis)) return null;
  try {
    const Constructor = (globalThis as unknown as { BarcodeDetector: DetectorConstructor }).BarcodeDetector;
    const supported = (await Constructor.getSupportedFormats?.()) ?? [];
    const formats = RETAIL_FORMATS.filter((format) => supported.includes(format));
    if (!formats.length) return null;
    const detector = new Constructor({ formats });

    return {
      kind: 'native',
      async decodeVideo(video) {
        try {
          const codes = await detector.detect(video);
          const found = codes.map((code) => normalizeBarcode(code.rawValue)).find((code) => isValidBarcode(code));
          return found ?? null;
        } catch {
          return null;
        }
      },
      async decodeImage(image) {
        try {
          const direct = await detector.detect(image);
          const fromDirect = direct.map((code) => normalizeBarcode(code.rawValue)).find((code) => isValidBarcode(code));
          if (fromDirect) return fromDirect;
        } catch {
          // Fall through to canvas scaling.
        }
        for (const maxDim of [2000, 1200]) {
          const canvas = drawImageToCanvas(image, maxDim);
          if (!canvas) continue;
          try {
            const codes = await detector.detect(canvas);
            const found = codes.map((code) => normalizeBarcode(code.rawValue)).find((code) => isValidBarcode(code));
            if (found) return found;
          } catch {
            // Try the next size.
          }
        }
        return null;
      },
      dispose() {
        // Browser-owned native detector needs no explicit teardown.
      }
    };
  } catch {
    return null;
  }
}

async function createZxingDecoder(): Promise<BarcodeDecoder> {
  const [{ BrowserMultiFormatOneDReader }, zxing] = await Promise.all([
    import('@zxing/browser'),
    import('@zxing/library')
  ]);
  const { BarcodeFormat, DecodeHintType } = zxing;
  const hints = new Map();
  hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.EAN_13, BarcodeFormat.UPC_A, BarcodeFormat.EAN_8]);
  hints.set(DecodeHintType.TRY_HARDER, true);
  const reader = new BrowserMultiFormatOneDReader(hints, {
    delayBetweenScanAttempts: 120,
    delayBetweenScanSuccess: 900
  });
  const canvas = document.createElement('canvas');

  function decodeCanvas(target: HTMLCanvasElement): string | null {
    try {
      const result = reader.decodeFromCanvas(target);
      const value = normalizeBarcode(result.getText());
      return isValidBarcode(value) ? value : null;
    } catch {
      // NotFoundException / ChecksumException are normal per-frame misses.
      return null;
    }
  }

  return {
    kind: 'zxing',
    async decodeVideo(video) {
      if (!drawVideoToCanvas(video, canvas)) return null;
      return decodeCanvas(canvas);
    },
    async decodeImage(image) {
      try {
        const result = await reader.decodeFromImageElement(image);
        const direct = normalizeBarcode(result.getText());
        if (isValidBarcode(direct)) return direct;
      } catch {
        // Fall back to canvas scaling for large or small photos.
      }
      for (const maxDim of [2000, 1200]) {
        const scaled = drawImageToCanvas(image, maxDim);
        const found = scaled ? decodeCanvas(scaled) : null;
        if (found) return found;
      }
      return null;
    },
    dispose() {
      // Own-canvas decoding never takes ownership of the MediaStream.
    }
  };
}

export async function createBarcodeDecoder(): Promise<BarcodeDecoder> {
  const native = await createNativeDecoder();
  return native ?? createZxingDecoder();
}
