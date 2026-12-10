// Opus → PCM for one speaking turn, tolerant of packets it cannot decode.
//
// The stock prism decoder fails, and destroys itself, on the first bad packet,
// so the rest of that person's turn was lost. Bad packets do arrive: while
// Discord's end-to-end voice encryption (DAVE) is being set up or re-keyed —
// right after the bot (re)joins, or when someone joins the channel —
// @discordjs/voice passes on frames it could not decrypt, and libopus rejects
// them ("The compressed data passed is corrupted"). Dropping such a packet
// loses 20 ms; the gap filler downstream keeps the turn in step with the clock.
import prism from 'prism-media';

export class TolerantOpusDecoder extends prism.opus.Decoder {
  /** @param {{ onCorruptPacket?: (err: Error) => void } & object} options prism decoder options */
  constructor({ onCorruptPacket = () => {}, ...options } = {}) {
    super(options);
    this.onCorruptPacket = onCorruptPacket;
  }

  _transform(chunk, encoding, done) {
    super._transform(chunk, encoding, (err) => {
      if (err) this.onCorruptPacket(err);
      done();
    });
  }
}
