import test from "node:test";
import assert from "node:assert/strict";
import { searchOptions, filterRocket, rocketSearchText } from "../search.mjs";
test("search validates scope-independent filters and date bounds", () => {
  const parse = (s) => searchOptions(new URLSearchParams(s));
  assert.throws(() => parse(""), { status: 400 });
  assert.throws(() => parse("q=hello&minDate=8&maxDate=7"), { status: 400 });
  assert.throws(() => parse("q=hello&kind=invalid"));
  assert.equal(parse("kind=photos&count=8").count, 8);
  assert.equal(parse("q=test").q, "test");
});
test("upstream search syntax and local filtering use consistent inclusive bounds", () => {
  const opts = { minDate: 0, maxDate: 86399, fromPeerId: "mira", kind: "links" };
  assert.equal(
    rocketSearchText("term", opts),
    "term from:mira after:30/12/1969 before:03/01/1970 has:url",
  );
  const hit = { kind: "text", text: "https://example.com", timestamp: 86399999 };
  assert.deepEqual(
    filterRocket([hit, { ...hit, timestamp: 86400000 }, { ...hit, text: "no link" }], opts),
    [hit],
  );
});
test("Rocket files use the local account-scoped download endpoint", async () => {
  const { rocketMessage } = await import("../rocket-provider.mjs");
  const dto = rocketMessage(
    {
      _id: "m/1",
      rid: "r",
      msg: "image",
      ts: 0,
      u: { _id: "member" },
      file: { _id: "file", name: "pic.png", type: "image/png" },
      attachments: [{ title: "pic.png", title_link: "/file-upload/file/pic.png?rc_token=secret" }],
    },
    "me",
    "a",
  );
  assert.equal(dto.attachment, "/api/chats/a%3Ar/messages/m%2F1/attachment?fileId=file");
  assert.equal(JSON.stringify(dto).includes("rc_token"), false);
});

test("Rocket date modifiers preserve matches on the requested day across month boundaries", () => {
  const start = Date.UTC(2026, 10, 29) / 1000;
  const opts = { minDate:start, maxDate:start+86399 };
  assert.equal(rocketSearchText("marker", opts), "marker after:27/11/2026 before:01/12/2026");
  const stamps = [start-1, start, start+86399, start+86400];
  assert.deepEqual(filterRocket(stamps.map(t=>({timestamp:t*1000})),opts).map(m=>m.timestamp/1000),stamps.slice(1,3));
});

test("multiple Rocket files keep their own download targets and external preview links", async () => {
  const {rocketMessage} = await import("../rocket-provider.mjs");
  const message = rocketMessage({
    _id:"m",rid:"room",ts:0,u:{_id:"me"},
    files:[{_id:"first",name:"one.txt"},{_id:"second",name:"two.txt"}],
    attachments:[
      {title:"two.txt",title_link:"/file-upload/second/two.txt?rc_token=secret"},
      {title:"one.txt",title_link:"/file-upload/first/one.txt"},
      {title:"Preview",title_link:"https://example.org/read"},
      {title:"Missing",title_link:"/file-upload/other/three.txt?rc_token=secret"}
    ]
  },"me","account");
  const links=message.raw.attachments.map(a=>a.title_link);
  assert.equal(new URL(links[0],"http://localhost").searchParams.get("fileId"),"second");
  assert.equal(new URL(links[1],"http://localhost").searchParams.get("fileId"),"first");
  assert.equal(links[2],"https://example.org/read");
  assert.equal(links[3],undefined);
  assert.ok(!JSON.stringify(message).includes("secret"));
});
