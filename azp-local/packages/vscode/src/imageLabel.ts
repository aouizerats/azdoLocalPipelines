export function imageLabel(reference: string): string {
  if (/\$\[|\$\(|\$\{\{/.test(reference)) return 'Image pending';
  const image = reference.split('@')[0];
  return image.slice(image.lastIndexOf('/') + 1).split(':')[0];
}
