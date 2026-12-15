export const JSON_MEDIA_TYPE = 'application/json';

const STRUCTURED_JSON_MEDIA_TYPE = /^application\/[a-z0-9!#$&^_.+-]+\+json$/;

function mediaTypeOf(contentType: string | undefined): string | undefined {
  return contentType?.split(';', 1)[0]?.trim().toLowerCase();
}

export function isJsonContentType(contentType: string | undefined): boolean {
  const mediaType = mediaTypeOf(contentType);
  if (mediaType === undefined) return false;
  return mediaType === JSON_MEDIA_TYPE || STRUCTURED_JSON_MEDIA_TYPE.test(mediaType);
}

export function isStructuredJsonContentType(contentType: string | undefined): boolean {
  const mediaType = mediaTypeOf(contentType);
  return mediaType !== undefined && STRUCTURED_JSON_MEDIA_TYPE.test(mediaType);
}
