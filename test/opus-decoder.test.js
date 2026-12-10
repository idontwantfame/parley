import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TolerantOpusDecoder } from '../src/voice/opus-decoder.js';

// A valid 20 ms Opus frame (the silence frame Discord itself sends) and a
// packet libopus rejects as invalid, like a frame still under Discord's
// end-to-end voice encryption.
const VALID_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);
const INVALID_PACKET = Buffer.from([0xff, 0xff]);
const PCM_BYTES_PER_FRAME = 640; // 20 ms of s16le mono at 16 kHz

function decodeAll(packets, options = {}) {
  const decoder = new TolerantOpusDecoder({ rate: 16000, channels: 1, frameSize: 320, ...options });
  const chunks = [];
  return new Promise((resolve, reject) => {
    decoder.on('data', (chunk) => chunks.push(chunk));
    decoder.on('error', reject);
    decoder.on('end', () => resolve(Buffer.concat(chunks)));
    for (const packet of packets) decoder.write(packet);
    decoder.end();
  });
}

test('an undecodable packet is skipped and the packets after it are still decoded', async () => {
  const pcm = await decodeAll([VALID_FRAME, INVALID_PACKET, VALID_FRAME]);
  assert.equal(pcm.length, 2 * PCM_BYTES_PER_FRAME);
});

test('each skipped packet is reported with the decoder error', async () => {
  const reported = [];
  await decodeAll([INVALID_PACKET, VALID_FRAME, INVALID_PACKET], { onCorruptPacket: (err) => reported.push(err) });
  assert.equal(reported.length, 2);
  assert.ok(reported.every((err) => err instanceof Error));
});
