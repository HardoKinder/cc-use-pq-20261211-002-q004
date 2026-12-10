import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { record } from "../src/intake/delimited.js";
import { evidence, save, verify } from "../src/report/audit.js";
import { saveSiteCheck, verifySiteCheck } from "../src/report/site-check.js";
import { contract, evidence as checks, fixture } from "./fixtures.js";

function spanningLeg() {
  const begin = record(["B", "First", "1", "7", "9", "Scout", "PipeA"]);
  const measure = record(["S", "First", "2", "10", "12", "measurement", "Metric",
    "0", "100", "usable", "交接前段"]);
  const image = record(["S", "First", "3", "13", "14", "image", "Image",
    "0", "100", "usable", "交接后段"]);
  const end = record(["E", "First", "4", "14", "15", "complete"]);
  return { begin, measure, image, end, source: Buffer.concat([begin, measure, image, end]) };
}

test("calibration handover splits a spanning record without approving or discarding it wholesale", async t => {
  const f = await fixture();
  t.after(f.close);
  const first = spanningLeg();
  await writeFile(f.path("a.log"), first.source);

  // Original calibration on file: Scout is certified only up to minute 12.
  const original = contract();
  original.devices[0].to = 12;
  await f.json("scope.json", original);
  const issued = await save(f.input, 18, f.path("original.json"));

  // The segment past the handover is rejected on its own; the earlier valid segment stays.
  assert.deepEqual(issued.report.rejected.map(row => [row.leg, row.sequence, row.reason]), [
    ["First", 3, "device_expired"],
  ]);
  assert.equal(issued.report.sessions[0].status, "complete");
  assert.deepEqual(issued.report.sessions[0].samples.map(row => [row.item, row.time]), [["Metric", 10]]);
  // The cross-handover record is not approved as a whole: no image evidence stands.
  assert.deepEqual(issued.report.zones[0].pieces.map(row => [row.from, row.to, row.state]), [
    [0, 100, "no_image"],
  ]);
  assert.equal(issued.report.zones[0].covered, 0);
  // The sample entirely under the original calibration, with delivered confirmations, stands.
  assert.equal(issued.report.zones[1].covered, 60);

  // The new calibration material arrives late and can only attest the later segment.
  const renewed = contract();
  renewed.devices[0].to = 30;
  await f.json("scope.json", renewed);
  const later = await save(f.input, 21, f.path("renewed.json"));
  assert.equal(later.report.zones[0].covered, 100);

  // Actual reconciliation uses the real handover: the new material cannot approve the old issue.
  await assert.rejects(() => verify(f.input, f.path("original.json")), /differs/);
  // The old valid segment is not discarded: the original issue still replays exactly.
  await f.json("scope.json", original);
  assert.equal((await verify(f.input, f.path("original.json"))).verified, true);

  // The on-site check reads the exact basis and the un-rewritten original sampling position.
  const exact = await evidence(f.path("original.json"), f.input.sources, "First", "Metric");
  assert.deepEqual(Buffer.from(exact.originalBase64, "base64"), first.measure);
  assert.equal(exact.sample.span.start, first.begin.length);
  assert.equal(exact.sample.span.end, first.begin.length + first.measure.length);

  const template = { check: "Exact", inspector: "Onsite", pipe: "PipeB", zone: "Drain",
    from: 10, to: 70, image: "Image", metric: "Metric", observed: 19, received: 20, result: "agrees" };
  const packet = { format: "survey-site/1", audit: issued.checksum,
    inspectors: [{ label: "Onsite", jurisdiction: ["PipeB"] }],
    checks: [template, { ...template, check: "Similar", image: "Image2" }] };
  await f.json("onsite.json", packet);
  const confirmed = await saveSiteCheck(f.path("original.json"), f.path("onsite.json"), 21, f.path("confirmed.json"));
  assert.deepEqual(confirmed.result.results.map(row => [row.check, row.state]), [
    ["Onsite/Exact", "verified"], ["Onsite/Similar", "replaced_sample"],
  ]);
  assert.equal((await verifySiteCheck(f.path("original.json"), f.path("onsite.json"), f.path("confirmed.json"))).verified, true);

  // Another packet with merely similar parameters cannot pass verification.
  packet.checks.push({ ...template, result: "different" });
  await f.json("onsite.json", packet);
  await assert.rejects(() =>
    verifySiteCheck(f.path("original.json"), f.path("onsite.json"), f.path("confirmed.json")), /differ/);
});

test("late confirmation for a spanning receipt fills only its own segment when delivered", async t => {
  const f = await fixture();
  t.after(f.close);
  const rows = checks().map(row => row.id === "QOne" ? { ...row, from: 50, to: 100, delivered: 21 } : row);
  await f.json("observations.json", { observations: rows });
  const before = await save(f.input, 18, f.path("before.json"));
  const after = await save({ ...f.input }, 21, f.path("after.json"));
  // Before the late receipt arrives the back segment is unproven; the rest is untouched.
  assert.equal(before.report.zones[0].covered, 0);
  assert.equal(before.report.zones[1].covered, 60);
  // After delivery only the proven segment is approved, never the whole spanning record.
  assert.deepEqual(after.report.zones[0].pieces.map(row => [row.from, row.to, row.state]), [
    [0, 50, "insufficient_witnesses"], [50, 100, "covered"],
  ]);
  assert.equal(after.report.zones[0].covered, 50);
  assert.equal((await verify(f.input, f.path("before.json"))).verified, true);
});
