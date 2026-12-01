import assert from "node:assert/strict";
import { test } from "node:test";
import { allShapes, SHAPES, sphereAndCube, stageAt } from "../src/components/ParticleField.js";

test("each shape is held, then morphs into the next; after the last comes the first", () => {
  assert.deepEqual(stageAt(0), { from: 0, to: 1, mix: 0 });
  assert.equal(stageAt(1).mix, 0, "holding the sphere");
  const going = [3, 4, 5].map((t) => stageAt(t).mix);
  assert.ok(going[0]! > 0 && going[0]! < going[1]! && going[1]! < going[2]!, "moving to the cube");
  assert.deepEqual(stageAt(6), { from: 1, to: 2, mix: 0 }, "holding the cube, the donut next");
  const loop = 5.5 * SHAPES.length;
  const last = stageAt(loop - 1);
  assert.equal(last.from, SHAPES.length - 1);
  assert.equal(last.to, 0, "the wave goes back to the sphere");
  assert.deepEqual(stageAt(loop + 1), stageAt(1), "and round again");
});

test("seven shapes, every dot placed in each, none collapsed or out of frame", () => {
  assert.deepEqual(
    [...SHAPES],
    ["sphere", "cube", "donut", "diamond", "cylinder", "helix", "wave"],
  );
  const { shapes, count } = allShapes(4800);
  assert.equal(shapes.length, SHAPES.length);
  for (const [index, shape] of shapes.entries()) {
    assert.equal(shape.length, count * 3, SHAPES[index]);
    let spread = 0;
    for (let i = 0; i < shape.length; i++) {
      const value = shape[i]!;
      assert.ok(
        Number.isFinite(value) && Math.abs(value) <= 1.2,
        `${SHAPES[index]} stays in frame`,
      );
      spread = Math.max(spread, Math.abs(value));
    }
    assert.ok(spread > 0.4, `${SHAPES[index]} is not collapsed to a point`);
  }
});

test("every dot has a place on the sphere and on the cube, in the same direction", () => {
  const { sphere, cube, seed, count } = sphereAndCube(4800);
  assert.ok(count >= 4000 && count <= 6000, `${count} dots`);
  assert.equal(sphere.length, count * 3);
  for (let i = 0; i < count; i++) {
    const [sx, sy, sz] = [sphere[i * 3]!, sphere[i * 3 + 1]!, sphere[i * 3 + 2]!];
    const [cx, cy, cz] = [cube[i * 3]!, cube[i * 3 + 1]!, cube[i * 3 + 2]!];
    assert.ok(Math.abs(Math.hypot(sx, sy, sz) - 1) < 1e-5, "on the unit sphere");
    assert.ok(
      Math.abs(Math.max(Math.abs(cx), Math.abs(cy), Math.abs(cz)) - 0.78) < 1e-5,
      "on the cube",
    );
    const cl = Math.hypot(cx, cy, cz);
    assert.ok(
      Math.abs(sx - cx / cl) + Math.abs(sy - cy / cl) + Math.abs(sz - cz / cl) < 1e-5,
      "same direction",
    );
    assert.ok(seed[i]! >= 0 && seed[i]! < 1);
  }
  assert.ok(sphereAndCube(2800).count < count, "fewer on a small or slow device");
});
