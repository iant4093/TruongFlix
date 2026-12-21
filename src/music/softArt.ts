// Blur once per cover. Only the final texture moves while music is playing.
// Drawing shifted copies also works on WebKit without CanvasRenderingContext2D.filter
// and does not need pixel readback from cross-origin artwork.
export const SOFT_SIZE = 512;
const CORE = 16;

function surface(size: number) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  return canvas.getContext('2d')!;
}

function step(from: CanvasImageSource, size: number) {
  const g = surface(size);
  g.imageSmoothingEnabled = true;
  g.drawImage(from, 0, 0, size, size);
  return g.canvas;
}

// Separable binomial blur. Crop a few pixels of overscan along each axis
// so transparent edges cannot bleed into the colours.
function soften(source: HTMLCanvasElement, horizontal: boolean) {
  const n = source.width;
  const g = surface(n);
  const weights = [1, 6, 15, 20, 15, 6, 1];
  const radius = 3;
  let sum = 0;
  for (let i = 0; i < weights.length; i++) {
    sum += weights[i];
    g.globalAlpha = weights[i] / sum;
    const shift = (i - radius) * 3;
    const pad = radius * 3;
    if (horizontal) g.drawImage(source, shift - pad, 0, n + 2 * pad, n);
    else g.drawImage(source, 0, shift - pad, n, n + 2 * pad);
  }
  return g.canvas;
}

export function paintSoft(canvas: HTMLCanvasElement, image: CanvasImageSource) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  let src = step(image, 128);
  while (src.width > CORE) src = step(src, src.width / 2);
  const core = src.getContext('2d')!;
  core.globalAlpha = 0.55;
  core.globalCompositeOperation = 'overlay';
  core.drawImage(src, 0, 0);
  core.globalAlpha = 1;
  core.globalCompositeOperation = 'source-over';
  core.fillStyle = 'rgba(0, 0, 0, 0.22)';
  core.fillRect(0, 0, CORE, CORE);

  src = soften(soften(step(src, 64), true), false);
  while (src.width < SOFT_SIZE / 2) src = step(src, src.width * 2);
  ctx.imageSmoothingEnabled = true;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
}
