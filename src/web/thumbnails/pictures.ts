/**
 * A model's stored pictures reach the page as data URLs or, kept as files on the server, as their
 * address (src/server/picture-urls.js), which an <img> or a canvas loads the same way.
 */
const ADDRESS = /^\/api\/model-photo\/[0-9a-f]{64}\.(png|jpg|webp|gif)$/;

/** A stored picture of the model: an image data URL, or the address of a picture file. */
export const isStoredPicture = (value: unknown): value is string => typeof value === 'string' && (value.startsWith('data:image') || ADDRESS.test(value));
