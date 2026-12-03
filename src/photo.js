// Photo compression. Runs on the phone before anything is uploaded.
//
// A modern phone photo is 3–8 MB. We turn it into:
//   • a full photo: at most 1280 px on the long side, JPEG, squeezed under ~160 KB
//   • a thumbnail:  at most 360 px, JPEG, under ~18 KB (used on the spot grid and in History)
// Both are stored in Firestore. Rotation from the camera (EXIF) is applied so photos are never sideways.

const FULL = { maxDim: 1280, maxBytes: 160 * 1024, quality: 0.82, minQuality: 0.45 };
const THUMB = { maxDim: 360, maxBytes: 18 * 1024, quality: 0.7, minQuality: 0.35 };

async function decode(file) {
  if (!file.type.startsWith('image/') && file.type !== '') throw new Error('Please choose a photo.');
  if (typeof createImageBitmap === 'function') {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { /* fall back below */ }
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that photo. Try taking it again.')); };
    img.src = url;
  });
}

const dataUrlBytes = (d) => Math.ceil(((d.length - d.indexOf(',') - 1) * 3) / 4);

function encode(source, { maxDim, maxBytes, quality, minQuality }) {
  const w0 = source.width, h0 = source.height;
  let scale = Math.min(1, maxDim / Math.max(w0, h0));
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  // Lower the JPEG quality step by step; if that's not enough, shrink the image and try again.
  for (let attempt = 0; attempt < 6; attempt++) {
    canvas.width = Math.max(1, Math.round(w0 * scale));
    canvas.height = Math.max(1, Math.round(h0 * scale));
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    let data;
    for (let q = quality; q >= minQuality - 1e-9; q -= 0.08) {
      data = canvas.toDataURL('image/jpeg', q);
      if (dataUrlBytes(data) <= maxBytes) return data;
    }
    scale *= 0.8;
  }
  throw new Error('Could not compress that photo. Please try again.');
}

export async function compressPhoto(file) {
  const bitmap = await decode(file);
  try {
    const full = encode(bitmap, FULL);
    const thumb = encode(bitmap, THUMB);
    return { full, thumb, originalBytes: file.size, fullBytes: dataUrlBytes(full), thumbBytes: dataUrlBytes(thumb) };
  } finally {
    bitmap.close?.();
  }
}

export function formatBytes(n) {
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return Math.max(1, Math.round(n / 1024)) + ' KB';
}
