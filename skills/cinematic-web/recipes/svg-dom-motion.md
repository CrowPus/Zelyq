# Recipe: SVG / DOM Motion (no footage)

## Use when
The motion is drawn, masked or revealed rather than filmed: a brush stroke or line that paints itself, a photo that dissolves into a shape, roles and labels that arrive one by one, cards that slide into place. It uses the copy and images already in the project. No video, no frame sequence, no canvas.

## Principle
Real DOM and inline SVG, animated by one scroll-scrubbed timeline. Text stays real text: selectable, translatable, readable by screen readers.

## Steps
1. Section shape: a tall track section with a sticky inner container, the same as any pinned scene.
2. Stroke: draw the path in inline SVG. Set `stroke-dasharray` and `stroke-dashoffset` to the path length (`getTotalLength()`), then scrub the offset to 0. A brush look comes from `stroke-linecap: round`, a varying `stroke-width` through several layered paths, or an SVG `<filter>` (turbulence + displacement), and never from a raster sequence.
3. Photo to brush: the existing image sits under an SVG `<mask>` or `clip-path` whose shape is the stroke. Scrub the mask so the photo is revealed or erased along the stroke. Keep explicit image width and height.
4. Content: roles, labels and the sentence are DOM elements staggered on the same timeline with `transform` and `opacity` only, and never animated layout properties.
5. One timeline: GSAP ScrollTrigger with `scrub`, or one rAF loop on the track's progress. Reverse scroll plays everything backwards for free.
6. Reduced motion: show the end state (stroke drawn, labels visible) with no travel.

## Mobile
Recompose: shorter track, the stroke re-drawn for a portrait frame (a separate path, not a scaled one), and labels stacked.

## Assets
`## Assets` in CINEMATIC.md is NONE NEEDED and lists the images and copy used by path.
