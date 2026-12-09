// Comics are lettered in ALL CAPS. A word tapped there should still read like a normal word — "origin", not "ORIGIN" —
// in the translation window, in "המילים שלי" and everywhere else it is shown. Words from normal text are never touched:
// a genuine acronym like "NASA" inside ordinary sentences stays as it is, because its surrounding text is not all caps.

const letterCount = (s) => (String(s || "").match(/[A-Za-z]/g) || []).length;

/** True when (nearly) every letter of `context` is a capital — i.e. this is all-caps lettering, not ordinary text. */
export function isAllCapsLettering(context) {
  const letters = String(context || "").match(/[A-Za-z]/g) || [];
  if (letters.length < 2) return false;
  let upper = 0;
  for (const c of letters) if (c === c.toUpperCase()) upper++;
  return upper / letters.length >= 0.85;
}

/**
 * Lower-cases a word / phrase that is written entirely in capitals ONLY when it comes from all-caps lettering
 * (`context` = the text it was tapped in). A lone "I" / "A" is kept; the pronoun "I" (also "I'm", "I'll") keeps its capital.
 */
export function normalizeCapsWord(text, context) {
  const t = String(text == null ? "" : text);
  if (letterCount(t) < 2) return t; // "I", "A", "?"
  if (t !== t.toUpperCase()) return t; // already mixed / lower case
  if (!isAllCapsLettering(context)) return t; // a real acronym in ordinary text
  return t.toLowerCase().replace(/\bi\b/g, "I");
}

/**
 * Saved words that were stored in capitals out of comic lettering (their stored sentence is all caps) become normal words.
 * Returns the SAME object when nothing needs fixing, so it never triggers a needless state update.
 */
export function fixCapsSavedWords(wordsObj) {
  if (!wordsObj) return wordsObj;
  let changed = false;
  const out = {};
  for (const [id, w] of Object.entries(wordsObj)) {
    const fixed = w && w.word ? normalizeCapsWord(w.word, w.context) : (w && w.word);
    if (w && w.word && fixed !== w.word) {
      out[id] = { ...w, word: fixed };
      changed = true;
    } else out[id] = w;
  }
  return changed ? out : wordsObj;
}
