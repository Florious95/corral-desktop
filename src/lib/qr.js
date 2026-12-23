import qrcode from 'qrcode-generator';

/**
 * Generate a QR matrix for React/SVG rendering. The dependency is a tiny
 * browser-side encoder; no canvas, image URL, or HTML injection is needed.
 */
export function createQrMatrix(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const code = qrcode(0, 'M');
  code.addData(text, 'Byte');
  code.make();
  const size = code.getModuleCount();
  const modules = Array.from({ length: size }, (_, row) => (
    Array.from({ length: size }, (_, col) => code.isDark(row, col))
  ));
  return { size, modules };
}

/** The same code as black and white RGBA pixels: `scale` pixels a module, a white `margin` around. */
export function qrRaster(text, { scale = 8, margin = 32 } = {}) {
  const matrix = createQrMatrix(text);
  if (!matrix) return null;
  const width = matrix.size * scale + margin * 2;
  const data = new Uint8ClampedArray(width * width * 4).fill(255);
  matrix.modules.forEach((cells, row) => cells.forEach((dark, col) => {
    if (!dark) return;
    for (let y = 0; y < scale; y++) {
      const start = (margin + row * scale + y) * width + margin + col * scale;
      for (let at = start; at < start + scale; at++) data.fill(0, at * 4, at * 4 + 3);
    }
  }));
  return { width, height: width, data };
}
