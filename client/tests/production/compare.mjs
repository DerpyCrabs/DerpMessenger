// Execute in a fresh DerpBird tab after the synthetic Alice Fixture history has settled.
// Keep this function self-contained so that it can also run via browser_evaluate.
export const measureWorkspace = async (cycles = 3) => {
  const q = (s) => document.querySelector(s),
    pause = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = () => performance.now(),
    results = [];
  const room = (name) =>
    [...document.querySelectorAll("[data-action=room]")].find((x) => x.textContent.includes(name));
  const loaded = (name, body, n) =>
    q(".chat-title h2")?.textContent === name &&
    q(".timeline")?.textContent.includes(body) &&
    document.querySelectorAll(".timeline article").length >= n;
  const alice = () => loaded("Alice Fixture", "Newest message from fixture", 51);
  const action = async (name, run, ok, rest = 110) => {
    const start = now();
    run();
    const sync = now() - start;
    while (!ok()) {
      if (now() - start > 4500)
        throw Error("timeout " + name + " " + q(".chat-title h2")?.textContent);
      await new Promise((r) => requestAnimationFrame(r));
    }
    const before = now();
    void document.body.offsetHeight;
    results.push({ name, ms: now() - start, sync, layout: now() - before });
    await pause(rest);
  };
  if (
    location.hostname !== "127.0.0.1" ||
    !["44941", "44942"].includes(location.port) ||
    !alice() ||
    !room("Release Channel") ||
    q("[name=message]")?.value !== ""
  )
    throw Error("start");
  for (let i = 0; i < cycles; i++) {
    await action(
      "channel",
      () => room("Release Channel").click(),
      () => loaded("All messages", "Development message 120", 50),
    );
    await action(
      "topicsBack",
      () => q("[data-action=topics-close]").click(),
      () => room("Alice Fixture"),
    );
    await action("alice", () => room("Alice Fixture").click(), alice);
    await action(
      "search",
      () => q("header.top [data-action=search]").click(),
      () => q("[name=term]"),
    );
    await action(
      "back",
      () => q("[data-action=close-search]").click(),
      () => !q("[name=term]") && room("Release Channel"),
    );
    await action(
      "details",
      () => q("header.top [data-value=details]").click(),
      () => q(".inspector")?.textContent.includes("Alice Fixture"),
      310,
    );
    await action(
      "close",
      () => q("header.top [data-value=details]").click(),
      () => !q(".inspector"),
    );
    await action(
      "draft",
      () => {
        let e = q("[name=message]");
        for (let v of ["D", "De", "Der", "Derp", "Derp!", ""]) {
          e.value = v;
          e.dispatchEvent(new Event("input", { bubbles: true }));
        }
      },
      () => q("[name=message]").value === "",
    );
  }
  return results;
};

// A separate pass after one initial send (message 81) on each isolated fixture.
export const measureSend = async (i) => {
  let q = (s) => document.querySelector(s),
    wait = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = () => performance.now();
  if (
    location.hostname !== "127.0.0.1" ||
    !["44941", "44942"].includes(location.port) ||
    q(".chat-title h2")?.textContent !== "Alice Fixture" ||
    q("[name=message]").value !== "" ||
    !q(".timeline")?.textContent.includes("Local draft check 2048")
  )
    throw Error("wrong fixture");
  const body = "Local fixture round " + i;
  let e = q("[name=message]");
  e.focus();
  e.value = body;
  e.dispatchEvent(new Event("input", { bubbles: true }));
  await wait(250);
  let start = now();
  q("form.composer [type=submit]").click();
  let shown, first;
  while (now() - start < 4000) {
    let a = [...document.querySelectorAll(".timeline article")].find((x) =>
      x.textContent.includes(body),
    );
    if (a) {
      void a.offsetHeight;
      shown ??= now() - start;
      first ??= a.dataset.message;
      if (Number(a.dataset.message) === 81 + i && q("[name=message]").value === "") {
        return {
          shown,
          confirmed: now() - start,
          firstIdNumeric: Number(first) > 0,
          id: Number(a.dataset.message),
        };
      }
    }
    await new Promise((r) => requestAnimationFrame(r));
  }
  throw Error("no confirmation");
};
