// Whisper turns breathing and clicks into closing phrases from video subtitles.
// They stay in the stored transcript, but the model must not get them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isInventedLine } from '../src/pipeline/invented-lines.js';
import { buildTranscript } from '../src/pipeline/summarize.js';

test('subtitle phrases that nobody said are recognised, in any spelling', () => {
  for (const text of ['Dzięki za oglądanie!', 'Dziękuje za oglądanie', 'Dziękuję za uwagę.', 'KONIEC!', 'Zdjęcia i montaż',
    'Wszystkie prawa zastrzeżone.', 'Napisy stworzone przez społeczność Amara.org', 'Dzięki za oglądanie! Dzięki za oglądanie!',
    'Thanks for watching!', 'Субтитры сделал DimaTorzok', 'Редактор субтитров А.Семкин Корректор А.Егорова', 'Продолжение следует...', 'Untertitel der Amara.org-Community']) {
    assert.equal(isInventedLine(text), true, text);
  }
});

test('real speech is kept, also when it contains such words', () => {
  for (const text of ['Do zobaczenia!', 'Thank you.', 'Koniec.', 'Koniec walki, dziękuję.', 'Dziękuję za uwagę, teraz pytania o budżet.',
    'Dzięki za oglądanie mieszkania w sobotę.', 'Napisy na grobie są zatarte.', 'We need subtitles by Friday.', 'All rights reserved belongs in the footer.', '']) {
    assert.equal(isInventedLine(text), false, text);
  }
});

const line = (startMs, displayName, text) => ({ userId: displayName, displayName, startMs, endMs: startMs + 900, text });

test('the transcript for the model leaves them out and keeps the times of the rest', () => {
  const lines = [line(0, 'Al', 'Dzięki za oglądanie!'), line(60_000, 'Al', 'Otwieram drzwi.'), line(61_000, 'Bo', 'KONIEC!'), line(62_000, 'Al', 'Są zamknięte.')];
  assert.equal(buildTranscript(lines), '[01:00] Al: Otwieram drzwi. Są zamknięte.');
});

test('a meeting with nothing else keeps its lines', () => {
  assert.equal(buildTranscript([line(0, 'Al', 'Thanks for watching!')]), '[00:00] Al: Thanks for watching!');
});
