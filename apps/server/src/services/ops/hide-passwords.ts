/**
 * A password a person types in the Ops chat never reaches Ops, the chat history or anything Ops
 * writes: it is hidden before the message is kept. Passwords go on the Store page or in Vault.
 */

export const HIDDEN_PASSWORD = "[password hidden: put it in Vault]";

// "password", in the languages people write to Ops in.
const WORD =
  "password|passwort|passwd|pwd|kennwort|mot de passe|mdp|contraseña|contrasena|senha|wachtwoord|parola|hasło|haslo|пароль";
// What may stand between the word and the password: "is", "ist jetzt", ":", "=".
const LINK = "(?:\\s*(?:is|was|ist|lautet|est|es|é|era|now|jetzt|new|neu|neues|:|=|-)\\s*)*";
const FIND = new RegExp(`(${WORD})(${LINK})(["'\`«“]?)([^\\s"'\`»”]{4,128})\\3`, "giu");

/** Whether a word looks like a password, not like "wrong" or "for": letters mixed with others. */
function looksLikePassword(word: string): boolean {
  const kinds = [/\p{Ll}/u, /\p{Lu}/u, /\d/u, /[^\p{L}\d]/u].filter((kind) =>
    kind.test(word),
  ).length;
  return kinds >= 2 && !/^\p{Lu}?\p{Ll}+[.,;:!?]?$/u.test(word);
}

/** The text with every password in it hidden, and whether one was. */
export function hidePasswords(text: string): { text: string; hidden: boolean } {
  let hidden = false;
  const next = text.replace(
    FIND,
    // The quotes around it go too: what is left says nothing of it.
    (whole, word: string, link: string, _quote: string, value: string) => {
      const bare = value.replace(/[.,;!?)]+$/u, "");
      if (!looksLikePassword(bare)) return whole;
      hidden = true;
      return `${word}${link}${HIDDEN_PASSWORD}${value.slice(bare.length)}`;
    },
  );
  return { text: next, hidden };
}
