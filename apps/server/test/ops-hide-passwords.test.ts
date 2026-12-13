import assert from "node:assert/strict";
import { test } from "node:test";
import { HIDDEN_PASSWORD, hidePasswords } from "../src/services/ops/hide-passwords.js";

test("a password typed in the Ops chat is hidden, in the languages people write in", () => {
  const cases = [
    "i have change the demo account to a@b.de and the password is Example4Demo@   also to login",
    "Password: s3cret!Pass",
    "das Passwort ist jetzt Kennung#2026",
    "pwd=hunter22",
    'the password is "Tr0ub4dor&3".',
  ];
  for (const text of cases) {
    const { text: kept, hidden } = hidePasswords(text);
    assert.equal(hidden, true, text);
    assert.ok(kept.includes(HIDDEN_PASSWORD), kept);
    for (const secret of [
      "Example4Demo@",
      "s3cret!Pass",
      "Kennung#2026",
      "hunter22",
      "Tr0ub4dor&3",
    ]) {
      assert.ok(!kept.includes(secret), kept);
    }
  }
  // The rest of the message stays as it was.
  assert.match(hidePasswords(cases[0] as string).text, /also to login$/);
});

test("talk about passwords that holds none stays as it is", () => {
  for (const text of [
    "the password is wrong",
    "Forgot password? Sign in",
    "I put the new password in Vault",
    "Passwort vergessen?",
    "what is the password for the demo account",
  ]) {
    assert.deepEqual(hidePasswords(text), { text, hidden: false });
  }
});
