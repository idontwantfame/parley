// Whisper learned from subtitled videos. On breathing, clicks and noise it often
// writes what stands at the end of those: thanks for watching, credits, "the end".
const PHRASES = [
  'dzi(?:ę|e)k(?:i|uj(?:ę|e)|ujemy) za (?:ogl(?:ą|a)danie|uwag(?:ę|e))',
  'zdj(?:ę|e)cia i monta(?:ż|z)',
  'wszystkie prawa zastrze(?:ż|z)one',
  '(?:thanks|thank you)(?: so much| very much)? for watching',
  'продолжение следует',
  'спасибо за просмотр',
  '(?:субтитры (?:сделал|создавал|подогнал)|редактор субтитров).*',
  'vielen dank f(?:ü|ue)rs zuschauen',
  'untertitel (?:der|von|im auftrag)[^!?…]*',
  "merci d['’]avoir regardé(?: cette vidéo)?",
  'gracias por ver(?: el v[ií]deo)?',
  'ご視聴ありがとうございました',
  // The credit of a subtitle community, in every language.
  '[^.!?…]*amara\\.org[^.!?…]*',
];
const INVENTED = new RegExp(`^(?:(?:${PHRASES.join('|')})[\\s.!?…。！]*)+$`, 'iu');
const THE_END = /^KONIEC!?$/; // in capitals; somebody saying "koniec" is not written like this

/** True for a transcript line that consists only of such phrases. */
export function isInventedLine(text) {
  const line = String(text ?? '').trim();
  return INVENTED.test(line) || THE_END.test(line);
}
