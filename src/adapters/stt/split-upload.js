// Cloud speech-to-text services refuse files over about 25 MB, which is 13
// minutes of a speaking turn without a pause. Larger recordings go out in parts
// that are cut where it is quiet, and the answers are joined again.
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

const HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2;
const SEARCH_SECONDS = 30; // a pause is looked for in the last seconds of a part
const FRAME_SECONDS = 0.1;

// The parts of a plain 16-bit WAV that matter here, or null for anything else.
function parseWav(header) {
  if (header.length < HEADER_BYTES || header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 36, 40) !== 'data') return null;
  const byteRate = header.readUInt32LE(28);
  const isPcm16 = header.readUInt16LE(34) === 8 * BYTES_PER_SAMPLE;
  return isPcm16 && byteRate > 0 ? { byteRate, blockAlign: header.readUInt16LE(32) } : null;
}

function wavOf(header, data) {
  const own = Buffer.from(header);
  own.writeUInt32LE(HEADER_BYTES - 8 + data.size, 4);
  own.writeUInt32LE(data.size, 40);
  return new Blob([own, data], { type: 'audio/wav' });
}

// Offset of the middle of the quietest tenth of a second in `audio`.
function quietestOffset(audio, frameBytes) {
  let best = { level: Infinity, offset: audio.length };
  for (let start = 0; start + frameBytes <= audio.length; start += frameBytes) {
    let level = 0;
    for (let i = start; i < start + frameBytes; i += BYTES_PER_SAMPLE) level += Math.abs(audio.readInt16LE(i));
    if (level < best.level) best = { level, offset: start + frameBytes / 2 };
  }
  return best.offset;
}

/** `file` (a Blob) as [{ blob, offsetSec }], each small enough to upload. */
export async function uploadParts(file, maxBytes = MAX_UPLOAD_BYTES) {
  const whole = [{ blob: file, offsetSec: 0 }];
  if (file.size <= maxBytes) return whole;
  const header = Buffer.from(await file.slice(0, HEADER_BYTES).arrayBuffer());
  const wav = parseWav(header);
  if (!wav) return whole;
  const aligned = (bytes) => bytes - (bytes % wav.blockAlign);
  const partBytes = aligned(maxBytes - HEADER_BYTES);
  const searchBytes = aligned(Math.min(SEARCH_SECONDS * wav.byteRate, partBytes / 2));
  const frameBytes = aligned(FRAME_SECONDS * wav.byteRate);
  const parts = [];
  for (let start = HEADER_BYTES; start < file.size;) {
    let end = Math.min(start + partBytes, file.size);
    if (end < file.size) {
      const searchFrom = end - searchBytes;
      const audio = Buffer.from(await file.slice(searchFrom, end).arrayBuffer());
      end = searchFrom + aligned(quietestOffset(audio, frameBytes));
    }
    parts.push({ blob: wavOf(header, file.slice(start, end)), offsetSec: (start - HEADER_BYTES) / wav.byteRate });
    start = end;
  }
  return parts;
}

const shifted = (items, offsetSec) => items.map((item) => ({ ...item, start: item.start + offsetSec, end: item.end + offsetSec }));

/** One transcript from the transcripts of the parts: [{ transcript, offsetSec }]. */
export function joinTranscripts(results) {
  if (results.length === 1) return results[0].transcript;
  const segments = results.flatMap(({ transcript, offsetSec }) => shifted(transcript.segments ?? [], offsetSec));
  return {
    text: results.map(({ transcript }) => transcript.text).filter(Boolean).join(' '),
    words: results.flatMap(({ transcript, offsetSec }) => shifted(transcript.words, offsetSec)),
    ...(segments.length ? { segments } : {}),
    language: results.find(({ transcript }) => transcript.language)?.transcript.language,
  };
}
