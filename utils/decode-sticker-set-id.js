/**
 * Decode Telegram sticker set ID to extract owner user ID and set number
 *
 * Two formats:
 * 1. Standard (32-bit user IDs): upper 32 bits = owner_id (unsigned),
 *    lower 32 bits = set_number
 * 2. Extended (64-bit user IDs): when byte 24-31 = 0xff:
 *    - owner_id = upper32 (unsigned) + 0x100000000, i.e. 2^32..2^33-1;
 *      when byte 16-23 is 0x3f, bit 31 of the owner is not in the upper half
 *      and is set from that flag (the rule Telegram clients such as AyuGram
 *      reverse-engineered: owner |= 0x80000000)
 *    - set_number = lower 4 bits
 *    - dc_id = bits 20-23
 *
 * gram.js gives the id as a signed int64, so owners from 2^31 up come in as
 * negative ids; the standard format reads the upper half unsigned. Either
 * signedness of input decodes the same.
 *
 * @param {BigInt} u64 - The sticker set ID as BigInt
 * @returns {{ ownerId: number, setId: number, dcId: number|null, isExtended: boolean }}
 */
function decodeStickerSetId (u64) {
  const id = BigInt.asIntN(64, BigInt(u64))
  const upper32 = id >> 32n
  const lower32 = id & 0xffffffffn
  const byte24 = (id >> 24n) & 0xffn

  let ownerId; let setId; let dcId = null; let isExtended = false

  if (byte24 === 0xffn) {
    // Extended format for 64-bit user IDs: the unsigned upper half plus 2^32,
    // with bit 31 coming either from the upper half or from the 0x3f flag in
    // byte 16-23. It was the signed half plus 0x180000000, right for the flag
    // shape but off by 2^31 when the upper half carries bit 31:
    // Darkness63_by_fStikBot, made by the bot for 6512927799 (0x184336437),
    // decoded as 4365444151, and Studio published it for a user Telegram
    // doesn't know.
    let owner = BigInt.asUintN(32, upper32)
    if (((id >> 16n) & 0xffn) === 0x3fn) owner |= 0x80000000n
    ownerId = owner + 0x100000000n
    setId = lower32 & 0xfn // lower 4 bits
    dcId = Number((lower32 >> 20n) & 0xfn) // bits 20-23
    isExtended = true
  } else {
    // Standard format for 32-bit user IDs
    ownerId = BigInt.asUintN(32, upper32)
    setId = lower32
  }

  return {
    ownerId: Number(ownerId),
    setId: Number(setId),
    dcId,
    isExtended
  }
}

module.exports = decodeStickerSetId
