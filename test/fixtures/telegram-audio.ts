// Complete synthetic mono silence streams, generated here without recordings or tools.
// Ogg Opus follows RFC 3533 / RFC 7845: identification, comments, then one silent packet.
function oggPage(packet: Buffer, sequence: number, flags: number, granule: number): Buffer {
  const page = Buffer.alloc(28 + packet.length);
  page.write("OggS"); page[5] = flags; page.writeBigUInt64LE(BigInt(granule), 6);
  page.writeUInt32LE(1, 14); page.writeUInt32LE(sequence, 18); page[26] = 1; page[27] = packet.length;
  packet.copy(page, 28);
  let crc = 0;
  for (const byte of page) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) crc = (crc << 1) ^ (crc & 0x80000000 ? 0x04c11db7 : 0);
  }
  page.writeUInt32LE(crc >>> 0, 22);
  return page;
}
const head = Buffer.alloc(19);
head.write("OpusHead"); head[8] = 1; head[9] = 1; head.writeUInt32LE(48000, 12);
const tags = Buffer.alloc(25);
tags.write("OpusTags"); tags.writeUInt32LE(9, 8); tags.write("synthetic", 12);
export const syntheticOgg = Buffer.concat([
  oggPage(head, 0, 2, 0), oggPage(tags, 1, 0, 0), oggPage(Buffer.from([0xf8, 0xff, 0xfe]), 2, 4, 960),
]);

// Two complete MPEG-1 Layer III mono frames, 128 kb/s at 44.1 kHz.
// Zero side information encodes no spectral coefficients (silence).
const frame = Buffer.alloc(417);
frame.set([0xff, 0xfb, 0x90, 0xc0]);
export const syntheticMp3 = Buffer.concat([frame, frame]);
export const syntheticTaggedMp3 = Buffer.concat([Buffer.from([73,68,51,4,0,0,0,0,0,0]), syntheticMp3]);
