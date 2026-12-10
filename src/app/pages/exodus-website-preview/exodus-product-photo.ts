const productPhotoEndpoint = '/api/exodus-storefront?photo=';

export function uploadedPhotoVersion(photo: string): string {
  if (!photo.startsWith(productPhotoEndpoint)) return '';
  return photo.match(/&v=([0-9a-f]{64})$/)?.[1] ?? '';
}

export function storefrontPhotoSrc(photo: string): string {
  return photo.startsWith('https://') || uploadedPhotoVersion(photo) ? photo : '/exodus-preview/' + photo;
}
