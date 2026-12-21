// Container detection from magic bytes.
//
// A file that reaches addSticker through a stored "original" (restore, copy,
// re-add of a sticker we made) carries no mime_type, duration or is_video,
// and legacy Telegram file_paths have no extension either. So a GIF/mp4
// original used to fall into the static pipeline and die in sharp.metadata as
// "invalid image" (prod log: `Input buffer contains unsupported image format
// ... First bytes: 0000001c667479706d7034320000000169736f6d` — an `ftypmp42`).
// When nothing else tells us what the bytes are, ask the bytes.

// Enough for the shortest signature we check; out-of-range reads below are
// safe (Buffer.toString clamps, buf[i] is undefined).
const MIN_BYTES = 4

// Major brands of HEVC-coded HEIF images (ISO/IEC 23008-12).
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs'])

// sharp's prebuilt libvips reads the HEIF container but has no HEVC decoder
// (AVIF only), so a HEIC photo fails in the decode with this text.
const HEIC_DECODE_ERROR = /HEVC|libde265/

/** True for the error sharp throws on a HEIC image. */
const isHeicDecodeError = (error) => HEIC_DECODE_ERROR.test(String(error?.message || ''))

/**
 * @param {Buffer|null|undefined} buf
 * @returns {'mp4'|'webm'|'gif'|'png'|'webp'|'jpeg'|'tgs'|'heic'|'avif'|null}
 */
const sniffMedia = (buf) => {
  if (!Buffer.isBuffer(buf) || buf.length < MIN_BYTES) return null

  // ISO BMFF: 4-byte box size, then 'ftyp' and the major brand. HEIC and AVIF
  // stills share the container with mp4 / mov / m4v and used to be taken for
  // a video here.
  if (buf.toString('latin1', 4, 8) === 'ftyp') {
    const brand = buf.toString('latin1', 8, 12)
    if (HEIC_BRANDS.has(brand)) return 'heic'
    if (brand === 'avif') return 'avif'
    // mif1 / msf1 name the container only; the codec is in the compatible
    // brands that follow (from byte 16, after the minor version).
    if (brand === 'mif1' || brand === 'msf1') {
      const size = Math.min(buf.readUInt32BE(0) || 0, buf.length, 64)
      for (let at = 16; at + 4 <= size; at += 4) {
        const compatible = buf.toString('latin1', at, at + 4)
        if (HEIC_BRANDS.has(compatible)) return 'heic'
        if (compatible === 'avif') return 'avif'
      }
      return 'heic'
    }
    return 'mp4'
  }
  // Matroska / WebM EBML header.
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm'
  if (buf.toString('latin1', 0, 6) === 'GIF87a' || buf.toString('latin1', 0, 6) === 'GIF89a') return 'gif'
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return 'png'
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg'
  // gzip — a .tgs is a gzipped Lottie JSON.
  if (buf[0] === 0x1f && buf[1] === 0x8b) return 'tgs'

  return null
}

const RASTER_IMAGES = new Set(['jpeg', 'png', 'webp', 'gif', 'avif', 'heic'])
// Little- and big-endian TIFF, which sharp reads too.
const TIFF_MAGIC = new Set(['49492a00', '4d4d002a'])

/**
 * Whether the bytes may go to sharp: a raster image by its signature, whatever
 * the sender's mime type says. SVG has none and is refused: a 1 KB file of
 * nested <use> renders for minutes on a libuv thread, and limitInputPixels
 * doesn't bound that. (HEIC passes: sharp's own error gives the HEIC advice.)
 */
const isRasterImage = (buf) => RASTER_IMAGES.has(sniffMedia(buf)) ||
  (Buffer.isBuffer(buf) && TIFF_MAGIC.has(buf.toString('hex', 0, 4)))

/** Throws for bytes that must not reach sharp (see isRasterImage). */
const assertRasterImage = (buf) => {
  if (!isRasterImage(buf)) throw new Error('not a raster image')
}

const VIDEO_CONTAINERS = new Set(['mp4', 'webm', 'gif'])

/** True for anything that has to go through the video converter. */
const isVideoContainer = (buf) => VIDEO_CONTAINERS.has(sniffMedia(buf))

module.exports = { sniffMedia, isVideoContainer, isRasterImage, assertRasterImage, isHeicDecodeError }
