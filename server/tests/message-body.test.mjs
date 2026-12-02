import assert from "node:assert/strict";
import test from "node:test";
import { editBody, sendBody, queueBody } from "../message-body.mjs";

test("send, queue and edit preserve UTF-16 offsets and whitespace of member mentions", () => {
  for (const schema of [editBody, sendBody, queueBody]) {
    const body = { text: "  🌲 Nina ", mentions:[{peerId:"u:42",offset:5,length:4}] };
    if (schema === queueBody) body.id = "retry";
    assert.deepEqual(schema(body), body);
    for (const [offset, length] of [[3,2],[2,1],[5,7]]) {
      assert.throws(() => schema({...body, mentions:[{peerId:"u:42",offset,length}]}));
    }
  }
});
