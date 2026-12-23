/** For names that someone else chose, such as a plugin's publisher. */

/**
 * Leaves out characters nobody sees, which can make two names look the same or change the text
 * beside them: control and direction marks, zero-width characters, soft hyphens and fillers.
 */
export const visibleText = (text: string) =>
  text
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[\p{Bidi_Control}\p{Default_Ignorable_Code_Point}\u2800]/gu, "")
    .replace(/\p{Zs}+/gu, " ");

const ALPHABETS = [
  /\p{Script=Latin}/u,
  /\p{Script=Cyrillic}/u,
  /\p{Script=Greek}/u,
  /\p{Script=Armenian}/u,
  /\p{Script=Cherokee}/u,
  /\p{Script=Coptic}/u,
];
/** Words made only of letters that look Latin, such as Cyrillic "асе". */
const LATIN_LOOKALIKES =
  /^[аеорсухіјѕһԁԛԝкмтвнгАВЕКМНОРСТУХІЈЅԌԚԜαικνορτυχΑΒΕΖΗΙΚΜΝΟΡΤΥΧοаօսհոգ\p{N}._-]+$/u;

/** Whether a name has a word that can pass for another one: mixed alphabets, or only lookalikes. */
export const looksLikeAnotherName = (text: string) =>
  text
    .normalize("NFKC")
    .split(/[\s·,/]+/u)
    .some((word) => {
      const used = ALPHABETS.filter((alphabet) => alphabet.test(word));
      return (
        used.length > 1 ||
        (used.length === 1 && used[0] !== ALPHABETS[0] && LATIN_LOOKALIKES.test(word))
      );
    });
