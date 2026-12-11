import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { captureStoreScreens } from "../src/store-shots.js";

/**
 * The screens that go into store screenshots, taken by a real headless Chromium from a small
 * app served here: a splash first, then a sign-in drawn the way React Native Web draws one
 * (placeholders, no labels, a div for a button), and the real screens behind it.
 */

const PASSWORD = "Demo-pass-7";
let server: http.Server;
let base: string;

const PAGE = (body: string) => `<!doctype html><html><body style="margin:0;font-family:sans-serif">
<div id="root"><img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="80" height="80"></div>
<script>
const signedIn = localStorage.getItem("token") === "ok";
setTimeout(() => { ${body} }, 400);
</script></body></html>`;

const SIGN_IN = `
  const root = document.getElementById("root");
  if (signedIn) { root.innerHTML = "<h1>Your tests</h1><p>Biology, chemistry and three offers today.</p>"; return; }
  root.innerHTML = '<h1>Welcome back</h1><p>Sign in to see your tests and offers.</p>' +
    '<input placeholder="name@example.com"><input type="password" placeholder="Your password">' +
    '<div role="button" tabindex="0" id="go">Sign in</div><p id="said"></p>';
  document.getElementById("go").onclick = () => {
    const [user, pass] = root.querySelectorAll("input");
    if (user.value === "demo@acme.com" && pass.value === ${JSON.stringify(PASSWORD)}) {
      localStorage.setItem("token", "ok");
      root.innerHTML = "<h1>Your tests</h1><p>Biology, chemistry and three offers today.</p>";
    } else {
      document.getElementById("said").textContent = "Wrong password: " + pass.value;
    }
  };`;

const OFFERS = `
  document.getElementById("root").innerHTML = signedIn
    ? "<h1>Offers</h1><p>Three offers picked for your tests this week.</p>"
    : "";
  if (!signedIn) location.replace("/");`;

before(async () => {
  server = http.createServer((request, response) => {
    const body = request.url?.startsWith("/offers") ? OFFERS : SIGN_IN;
    response.writeHead(200, { "content-type": "text/html" }).end(PAGE(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const phone = { device: "iphone" as const, viewport: { width: 390, height: 844, scale: 1 } };
const screens = [
  { path: "/", steps: [] },
  { path: "/offers", steps: [] },
];

test("without signing in, every screen is the sign-in or a logo, and it says so", async () => {
  const taken = await captureStoreScreens(base, { ...phone, screens, settleMs: 800 });
  assert.equal(taken.signIn, null);
  assert.match(taken.screens[0]?.problems.join(" ") ?? "", /sign-in screen/);
  assert.match(taken.screens[1]?.problems.join(" ") ?? "", /sign-in screen|Almost nothing shows/);
});

test("signed in once with the demo account, every screen shows the app's real content", async () => {
  const taken = await captureStoreScreens(base, {
    ...phone,
    screens,
    settleMs: 800,
    signIn: { path: "/", user: "demo@acme.com", password: PASSWORD, submit: "Sign in" },
  });
  assert.equal(taken.signIn, null, "signed in");
  assert.deepEqual(
    taken.screens.map((shot) => shot.problems),
    [[], []],
  );
  assert.match(taken.screens[0]?.text ?? "", /Biology/);
  assert.match(taken.screens[1]?.text ?? "", /Three offers/, "still signed in on the next screen");
});

test("a sign-in that fails says what the screen said, and never the password", async () => {
  const wrong = "Not-the-pass-1";
  const taken = await captureStoreScreens(base, {
    ...phone,
    screens: [{ path: "/", steps: [] }],
    settleMs: 300,
    signIn: { path: "/", user: "demo@acme.com", password: wrong, submit: "Sign in" },
  });
  assert.match(taken.signIn ?? "", /did not work/);
  assert.match(taken.signIn ?? "", /Wrong password/);
  assert.ok(!(taken.signIn ?? "").includes(wrong), "the password is hidden");
});
