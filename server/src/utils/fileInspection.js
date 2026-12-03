import crypto from 'node:crypto';
import { ValidationError } from './errors.js';

export const ALLOWED_ATTACHMENT_MIME_TYPES = Object.freeze([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
  'text/plain',
]);

export function sanitizeFileName(rawName) {
  const base = String(rawName || 'attachment')
    .replace(/[\r\n"\\/;<>:*?|]/g, '_')
    .replace(/\.\.+/g, '.')
    .trim();
  const safe = base || 'attachment';
  return safe.slice(0, 180);
}

/**
 * Inspects actual binary magic bytes (never trusting client extension or header)
 * to determine true MIME type for supported FieldSync inspection attachment formats.
 */
export function detectBufferMimeType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }

  // PDF: %PDF-
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }

  // Plain UTF-8 text (forbid NUL bytes or binary control characters except \t \r \n)
  for (let i = 0; i < Math.min(buffer.length, 8192); i += 1) {
    const b = buffer[i];
    if (b === 0 || (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d)) {
      return null;
    }
  }
  const decoded = buffer.toString('utf8');
  if (Buffer.from(decoded, 'utf8').equals(buffer)) {
    return 'text/plain';
  }

  return null;
}

export function validateAttachmentBinary({ buffer, expectedMimeType, expectedSize, expectedChecksumSha256, maxBytes }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ValidationError('Attachment file cannot be empty.', [{ field: 'file', issue: 'Empty payload' }], 'EMPTY_ATTACHMENT');
  }

  if (buffer.length > maxBytes) {
    throw new ValidationError(
      `Attachment exceeds maximum allowed size of ${maxBytes} bytes.`,
      [{ field: 'fileSize', maxBytes, actualBytes: buffer.length }],
      'ATTACHMENT_TOO_LARGE'
    );
  }

  if (buffer.length !== Number(expectedSize)) {
    throw new ValidationError(
      `Attachment size mismatch: expected ${expectedSize} bytes, received ${buffer.length} bytes.`,
      [{ field: 'fileSize', expectedSize, actualBytes: buffer.length }],
      'SIZE_MISMATCH'
    );
  }

  const actualChecksum = crypto.createHash('sha256').update(buffer).digest('hex');
  if (actualChecksum !== String(expectedChecksumSha256 || '').toLowerCase()) {
    throw new ValidationError(
      'Attachment SHA-256 checksum mismatch.',
      [{ field: 'checksumSha256', expected: expectedChecksumSha256, actual: actualChecksum }],
      'CHECKSUM_MISMATCH'
    );
  }

  const detectedMime = detectBufferMimeType(buffer);
  if (!detectedMime || !ALLOWED_ATTACHMENT_MIME_TYPES.includes(detectedMime)) {
    throw new ValidationError(
      'Unsupported or unsafe file content detected.',
      [{ field: 'mimeType', detectedMime }],
      'UNSUPPORTED_FILE_CONTENT'
    );
  }

  if (detectedMime !== expectedMimeType) {
    throw new ValidationError(
      `Declared MIME type (${expectedMimeType}) does not match actual file content (${detectedMime}).`,
      [{ field: 'mimeType', declared: expectedMimeType, detected: detectedMime }],
      'MIME_CONTENT_MISMATCH'
    );
  }

  return { actualChecksum, detectedMime, sizeBytes: buffer.length };
}
