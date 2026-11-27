'use strict';

/**
 * The picture type a download's first bytes show, for sites that send pictures as
 * application/octet-stream under URLs without an extension (model-folders.js saveFromSite).
 * Only formats with a signature long enough not to be mistaken: PNG, JPEG, GIF, WebP and AVIF.
 */

/**
 * The extension ('.png', '.jpg', '.gif', '.webp', '.avif') for a picture's first bytes, or null.
 * @param {Buffer} head
 */
function pictureExtension(head) {
  if (!Buffer.isBuffer(head) || head.length < 12) return null;
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return '.jpg';
  const ascii = head.subarray(0, 12).toString('latin1');
  if (ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a')) return '.gif';
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') return '.webp';
  // ISO media: a size, then 'ftyp' and the brand. avif = a picture, avis = a picture sequence.
  if (ascii.slice(4, 8) === 'ftyp' && (ascii.slice(8, 12) === 'avif' || ascii.slice(8, 12) === 'avis')) return '.avif';
  return null;
}

module.exports = { pictureExtension };
