import test from "node:test";
import assert from "node:assert/strict";
import { roomRange } from "../room-window.ts";

test("short inboxes stay mounted including the last room", () => {
  assert.deepEqual(roomRange(120, 500, 600, 52), { start: 0, end: 120 });
});
test("a scrolled compact inbox retains overscan and includes its final row", () => {
  const result = roomRange(2001, 2001 * 40 - 600, 600, 40);
  assert.equal(result.end, 2001);
  assert.equal(result.start, 1978);
});
