import test from "node:test";
import assert from "node:assert/strict";
import {
  discoverCouncilDocuments, fetchOfficialSource, wexfordLinks, southLinks, dublinLinks,
} from "../src/council-received-discovery.mjs";

const FIXTURES = {
  WEXFORD: `<h2>Valid Planning Applications Received</h2>
    <a href="/sites/default/files/content/Planning/PlanningLists/Valid%20applications%20received%20week%20ending%2013.12.2026.pdf">View</a>
    <h2>Invalid Planning Applications Received</h2>`,
  SOUTHDUBLIN: `<div>11/12/2026 <a href="/Home/ViewWeeklyListDocument/3999">1 Applications Received</a></div>`,
  FINGAL: `<table><tr><td>Week 41</td><td>
    <a href="/system/files/planning-weekly-lists/2026%20Week%2041/applications-received.doc">View</a>
  </td></tr></table>`,
  DUBLINCITY: [1,2,3,4,5].map(area =>
    `<a href="/sites/default/files/2026-12/a${area}-wpl-50-26.docx">A${area}</a>`).join(""),
};

function fixtureSource(failures = {}) {
  return async (url, authority) => {
    if (failures[authority]) throw Error(failures[authority]);
    if (authority === "SOUTHDUBLIN" && url.includes("?p=")) return "<html></html>";
    return FIXTURES[authority];
  };
}

test("one council source failure does not discard documents verified from other councils", async () => {
  const result = await discoverCouncilDocuments({
    source: fixtureSource({ DUBLINCITY: "DUBLINCITY HTTP 403" }),
  });
  assert.deepEqual(result.failures, [{ authority: "DUBLINCITY", error: "DUBLINCITY HTTP 403" }]);
  assert.deepEqual([...new Set(result.docs.map(x => x.authority))].sort(), ["FINGAL","SOUTHDUBLIN","WEXFORD"]);
  assert.equal(result.docs.length, 3);
  assert.ok(result.docs.every(x => x.week_ending >= "2026-08-01"));
});

test("a source returning no verifiable documents is reported without aborting others", async () => {
  const result = await discoverCouncilDocuments({
    source: async (url, authority) => authority === "WEXFORD" ? "<html>empty</html>" : fixtureSource()(url, authority),
  });
  assert.equal(result.docs.length, 7);
  assert.equal(result.failures[0].authority, "WEXFORD");
});

test("all council discovery failures produce no documents and record every authority", async () => {
  const result = await discoverCouncilDocuments({
    source: async (url, authority) => { throw Error(authority + " HTTP 503"); },
  });
  assert.equal(result.docs.length, 0);
  assert.deepEqual(result.failures.map(x => x.authority).sort(),
    ["DUBLINCITY","FINGAL","SOUTHDUBLIN","WEXFORD"]);
});

test("transient transport/server failures retry within bounds before succeeding", async () => {
  let calls = 0;
  const text = await fetchOfficialSource("https://www.wexfordcoco.ie/test.pdf", "WEXFORD", {
    sleepImpl: async () => {},
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 503, arrayBuffer: async () => Buffer.alloc(0) };
      return { ok: true, status: 200, arrayBuffer: async () => Buffer.from("verified") };
    },
  });
  assert.equal(calls, 2);
  assert.equal(text, "verified");
});

test("HTTP 403 access restriction is not retried or bypassed", async () => {
  let calls = 0;
  await assert.rejects(
    () => fetchOfficialSource("https://www.dublincity.ie/index", "DUBLINCITY", {
      sleepImpl: async () => {},
      fetchImpl: async () => {
        calls += 1;
        return { ok: false, status: 403, arrayBuffer: async () => Buffer.alloc(0) };
      },
    }),
    /DUBLINCITY HTTP 403/,
  );
  assert.equal(calls, 1);
});

test("transient retries stay bounded and surface the final failure", async () => {
  let calls = 0;
  await assert.rejects(
    () => fetchOfficialSource("https://www.fingal.ie/index", "FINGAL", {
      sleepImpl: async () => {},
      fetchImpl: async () => {
        calls += 1;
        return { ok: false, status: 502, arrayBuffer: async () => Buffer.alloc(0) };
      },
    }),
    /FINGAL HTTP 502/,
  );
  assert.equal(calls, 3);
});

test("source helpers reject links outside the official council host", () => {
  assert.throws(() => wexfordLinks(`Valid Planning Applications Received
    <a href="https://example.org/week%20ending%2013.12.2026.pdf">x</a>
    Invalid Planning Applications Received`), /No current Wexford/);
  assert.equal(southLinks(`<div>11/12/2026 <a href="https://example.org/Home/ViewWeeklyListDocument/1">1 Applications Received</a></div>`,
    "https://planning.southdublin.ie/Home/WeeklyLists").length, 0);
  assert.ok(dublinLinks(FIXTURES.DUBLINCITY).length >= 5);
});
