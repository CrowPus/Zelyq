import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ArtDesign,
  escapeHtml,
  featureArtHtml,
  screenArtHtml,
  titleHtml,
} from "../src/store-art.js";

/** The store screenshots' artwork as HTML; drawing it to PNG needs a browser and is tested with one. */

const design: ArtDesign = {
  layout: "caption-top",
  background: "#0f172a",
  backgroundTo: "#1e3a8a",
  angle: 160,
  textColor: "#ffffff",
  accent: "#facc15",
  font: "sans",
  glow: true,
};
const png = Buffer.from("89504e470d0a1a0a", "hex");
/** Something the page would fetch (an SVG's xmlns is a name, not a fetch). */
const FETCHES = /(?:src|href)=["']?https?:|url\(["']?https?:|@import/;

test("a caption is text, never markup; *one word* is the accent", () => {
  assert.equal(
    escapeHtml(`<img src=x onerror="1">&'`),
    "&lt;img src=x onerror=&quot;1&quot;&gt;&amp;&#39;",
  );
  const html = titleHtml("Pay in *seconds*", "#facc15");
  assert.match(html, /seconds/);
  assert.match(html, /#facc15/);
  assert.doesNotMatch(titleHtml("<b>bold</b>", undefined), /<b>/);
});

test("every layout draws at exactly the store's size, with the screen, its caption and the fonts inside", () => {
  for (const layout of ["caption-top", "caption-bottom", "full-bleed", "split-tilt"] as const) {
    const html = screenArtHtml({
      kind: "screens",
      width: 1290,
      height: 2796,
      device: "iphone",
      design: { ...design, layout },
      title: "Track every *order*",
      subtitle: "From cart to door",
      screen: png,
      screenPoints: { width: 430, height: 932 },
      statusColor: "#ffffff",
      statusLight: false,
    });
    assert.match(html, /1290px/, layout);
    assert.match(html, /2796px/, layout);
    assert.match(html, /data:image\/png;base64,/, `${layout}: the screen is inside the page`);
    assert.match(html, /order/, layout);
    assert.match(html, /@font-face/, `${layout}: fonts come with the page, never from the network`);
    assert.doesNotMatch(html, FETCHES, `${layout}: nothing is fetched while drawing`);
  }
});

test("Google Play's feature graphic: 1024×500 with the name and line", () => {
  const html = featureArtHtml({
    kind: "feature",
    width: 1024,
    height: 500,
    design,
    appName: "Shop & Go",
    tagline: "Groceries in minutes",
    icon: png,
    screen: null,
    screenPoints: { width: 360, height: 800 },
    statusColor: "#ffffff",
    statusLight: false,
  });
  assert.match(html, /1024px/);
  assert.match(html, /500px/);
  assert.match(html, /Shop &amp; Go/);
  assert.doesNotMatch(html, FETCHES);
});
