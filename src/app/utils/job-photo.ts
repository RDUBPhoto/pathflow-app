const MAX_SOURCE_BYTES = 25 * 1024 * 1024;
const TARGET_BYTES = 350 * 1024;
const MAX_EDGE = 1600;

export function canResizeJobPhoto(file: File): boolean {
  return file.size > 0 && file.size <= MAX_SOURCE_BYTES &&
    (/^image\/(jpeg|png|webp|heic|heif)$/i.test(file.type) ||
      ((!file.type || file.type === 'application/octet-stream') && /\.(jpe?g|png|webp|heic|heif)$/i.test(file.name)));
}

export function compactJobPhoto(file: File): Promise<File> {
  return compactPhoto(file, 'image/webp');
}

export async function compactPhoto(file: File, type: 'image/webp' | 'image/jpeg'): Promise<File> {
  if (!canResizeJobPhoto(file)) throw new Error('Choose a JPEG, PNG, WebP, or HEIC photo under 25 MB.');
  const original = URL.createObjectURL(file);
  const image = new Image();
  try {
    image.src = original;
    try { await image.decode(); }
    catch { throw new Error('This device could not open the photo. Try taking it again or choosing a JPEG or PNG.'); }
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('This photo could not be opened.');
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Could not prepare the photo.');
    let scale = Math.min(1, MAX_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
    for (let attempt = 0; attempt < 6; attempt++) {
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, attempt === 0 ? .8 : .68));
      if (!blob || blob.type !== type) {
        throw new Error(`This browser could not save ${type === 'image/webp' ? 'WebP' : 'JPEG'}. Try an updated browser.`);
      }
      if (blob.size <= TARGET_BYTES) {
        const extension = type === 'image/webp' ? '.webp' : '.jpg';
        return new File([blob], file.name.replace(/\.[^.]+$/, '') + extension, { type });
      }
      scale *= .75;
    }
    throw new Error('Could not make this photo small enough. Try another photo.');
  } finally {
    URL.revokeObjectURL(original);
  }
}
