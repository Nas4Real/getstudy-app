import { createHash } from 'node:crypto';
import type { MultimodalImageAttachment } from './publication-gate.ts';

export const MAX_VISION_CROPS_PER_REQUEST = 8;
export const MAX_VISION_CROP_DECODED_BYTES = 3 * 1024 * 1024;
export const MAX_VISION_CROP_DATA_URL_CHARS = 4_200_000;
const MAX_VISION_CROPS_INSPECTED = 32;

const HEX64_RE = /^[0-9a-f]{64}$/;
const INLINE_IMAGE_DATA_URL_RE =
  /^data:image\/(png|jpeg|webp);base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/;

function matchesImageMagicBytes(mime: string, buf: Buffer): boolean {
  if (mime === 'png') {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (mime === 'jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === 'webp') {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

export type VisionCropValidationResult =
  | { readonly ok: true; readonly crop: MultimodalImageAttachment }
  | { readonly ok: false; readonly reason: string };

/**
 * Shared cryptographic crop validator used identically across checked-workflow,
 * critic-verifier, and OpenRouter gateway protocol (#10, X-ad5fd610bd, F-eb82f99081).
 * Verifies:
 *  1. `orientationNormalized === true` (upright canonicalized before digesting)
 *  2. Lowercase 64-hex SHA-256 `cropDigest`
 *  3. Strict canonical RFC 4648 base64 `data:image/(png|jpeg|webp);base64,...` within byte caps
 *  4. Magic bytes match declared MIME type (prevents MIME/format confusion)
 *  5. Decoded raw bytes SHA-256 === `cropDigest` AND canonical round-trip re-encoding
 *  6. Optional membership in `authorizedDigests` allowlist bound to current doc revision
 */
export function validateVisionCropAttachment(
  crop: MultimodalImageAttachment | null | undefined,
  authorizedDigests?: ReadonlySet<string>,
): VisionCropValidationResult {
  if (!crop || typeof crop !== 'object') {
    return { ok: false, reason: 'invalid_crop_object' };
  }
  if (crop.orientationNormalized !== true) {
    return { ok: false, reason: 'crop_not_orientation_normalized' };
  }
  if (typeof crop.cropDigest !== 'string' || !HEX64_RE.test(crop.cropDigest)) {
    return { ok: false, reason: 'invalid_crop_digest_format' };
  }
  if (typeof crop.dataUrl !== 'string' || crop.dataUrl.length === 0 || crop.dataUrl.length > MAX_VISION_CROP_DATA_URL_CHARS) {
    return { ok: false, reason: 'invalid_crop_data_url' };
  }
  const match = INLINE_IMAGE_DATA_URL_RE.exec(crop.dataUrl);
  if (!match || !match[1] || !match[2]) {
    return { ok: false, reason: 'invalid_crop_data_url' };
  }
  const mime = match[1];
  const rawBase64 = match[2];
  const decoded = Buffer.from(rawBase64, 'base64');
  if (decoded.length === 0 || decoded.length > MAX_VISION_CROP_DECODED_BYTES) {
    return { ok: false, reason: 'empty_or_oversized_crop_bytes' };
  }
  const canonicalBase64 = decoded.toString('base64');
  if (canonicalBase64 !== rawBase64) {
    return { ok: false, reason: 'non_canonical_base64_crop' };
  }
  if (!matchesImageMagicBytes(mime, decoded)) {
    return { ok: false, reason: 'crop_magic_bytes_mismatch' };
  }
  const computedDigest = createHash('sha256').update(decoded).digest('hex');
  if (computedDigest !== crop.cropDigest) {
    return { ok: false, reason: 'crop_digest_bytes_mismatch' };
  }
  if (authorizedDigests && !authorizedDigests.has(crop.cropDigest)) {
    return { ok: false, reason: 'crop_digest_not_authorized' };
  }
  return {
    ok: true,
    crop: {
      ...crop,
      dataUrl: `data:image/${mime};base64,${canonicalBase64}`,
    },
  };
}

export function filterAuthorizedVisionCrops(
  crops: readonly MultimodalImageAttachment[] | undefined,
  authorizedDigests: ReadonlySet<string>,
): {
  readonly valid: readonly MultimodalImageAttachment[];
  readonly rejectedCount: number;
  readonly rejectionReasons: readonly string[];
} {
  if (!Array.isArray(crops) || crops.length === 0) {
    return { valid: [], rejectedCount: 0, rejectionReasons: [] };
  }
  const valid: MultimodalImageAttachment[] = [];
  const rejectionReasons: string[] = [];
  let rejectedCount = 0;

  const inspectLimit = Math.min(crops.length, MAX_VISION_CROPS_INSPECTED);
  if (crops.length > inspectLimit) {
    rejectedCount += crops.length - inspectLimit;
    rejectionReasons.push('max_vision_crops_exceeded');
  }

  for (let i = 0; i < inspectLimit; i += 1) {
    const crop = crops[i];
    if (valid.length >= MAX_VISION_CROPS_PER_REQUEST) {
      rejectedCount += 1;
      rejectionReasons.push('max_vision_crops_exceeded');
      continue;
    }
    const res = validateVisionCropAttachment(crop, authorizedDigests);
    if (res.ok) {
      valid.push(res.crop);
    } else {
      rejectedCount += 1;
      rejectionReasons.push(res.reason);
    }
  }

  return { valid, rejectedCount, rejectionReasons };
}
