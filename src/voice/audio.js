import { stat } from 'node:fs/promises';
import { createReadStream, createWriteStream, readdirSync, statSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { join } from 'node:path';

// Filenames live under audio/<meetingId>/, so userId+startMs is enough and avoids
// the underscore-in-channel-name parsing bug of the old implementation.
export function pcmName(userId, startMs) {
  return `${userId}_${startMs}.pcm`;
}

export function parsePcmName(name) {
  const base = name.replace(/\.pcm$/, '');
  const idx = base.lastIndexOf('_');
  return { userId: base.slice(0, idx), startMs: Number(base.slice(idx + 1)) };
}

/**
 * Is this file of an audio folder a recorded speaking turn? A crash leaves
 * empty ones behind, which a provider would refuse (or invent text for).
 */
export function isRecordedTurn(audioDir, name) {
  if (!name.endsWith('.pcm')) return false;
  try { return statSync(join(audioDir, name)).size > 0; } catch { return false; } // removed meanwhile
}

// The captured PCM is always s16le/16kHz/mono, so a valid WAV is just this
// 44-byte RIFF/fmt/data header followed by the raw PCM bytes — no ffmpeg needed.
const CHANNELS = 1;
const SAMPLE_RATE = 16000;
const BITS_PER_SAMPLE = 16;
const BLOCK_ALIGN = (CHANNELS * BITS_PER_SAMPLE) / 8; // 2
const BYTE_RATE = SAMPLE_RATE * BLOCK_ALIGN; // 32000

/** When the audio in this folder ends (epoch ms): the latest turn's start plus its length. Null without any. */
export function recordedUntilMs(audioDir) {
  let names = [];
  try { names = readdirSync(audioDir); } catch { return null; } // no audio was saved
  const ends = names.filter((name) => isRecordedTurn(audioDir, name)).map((name) => (
    parsePcmName(name).startMs + Math.floor(statSync(join(audioDir, name)).size / (BYTE_RATE / 1000))
  )).filter(Number.isFinite);
  return ends.length ? Math.max(...ends) : null;
}

export function wavHeader(dataLength) {
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataLength, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // fmt chunk size (PCM)
  buf.writeUInt16LE(1, 20); // audio format: 1 = PCM
  buf.writeUInt16LE(CHANNELS, 22);
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(BYTE_RATE, 28);
  buf.writeUInt16LE(BLOCK_ALIGN, 32);
  buf.writeUInt16LE(BITS_PER_SAMPLE, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataLength, 40);
  return buf;
}

// Stream the PCM into the WAV instead of buffering the whole track in memory.
// The header needs the data length up front, which we get from stat() (the PCM
// is already fully written on disk by capture). A long uninterrupted speaking
// turn can be 100+ MB; the old readFile + Buffer.concat held ~2x that in RAM.
export async function convertPcmToWav(pcmPath, wavPath) {
  const { size } = await stat(pcmPath);
  const out = createWriteStream(wavPath);
  // Concatenate the header stream and the PCM file stream into the WAV. pipeline
  // wires up backpressure, waits for the full flush, and propagates any error
  // (and destroys the streams) so there are no dangling handles or rejections.
  const header = Readable.from([wavHeader(size)]);
  await pipeline(
    async function* () {
      yield* header;
      yield* createReadStream(pcmPath);
    },
    out,
  );
  return wavPath;
}
