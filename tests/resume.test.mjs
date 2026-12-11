
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createFolioServer, listenLocal } from '../origin/http.mjs';
import { Directory } from '../folio/directory.mjs';
import { buildSurveyVolume } from '../folio/volume.mjs';
import { decodeSheet, inspectSheetPrefix } from '../folio/sheet.mjs';
import { HttpVolume } from '../delivery/http-reader.mjs';
import { PageStore } from '../delivery/page-store.mjs';
import { TraceBook } from '../delivery/timeline.mjs';
import { makeHandoff, sheetMarkdown } from '../handoff/documents.mjs';
import { checkHandoff } from '../handoff/check.mjs';

// Mirrors origin/range.mjs paceFor() for the short line: the first matching
// request is cut after 12288 page bytes (three 4096-byte chunks).
const CUT_BYTES = 12_288;

let spring;
let server;
let site;
let directory;

before(async () => {
  spring = buildSurveyVolume('spring');
  server = await createFolioServer();
  site = await listenLocal(server, 0);
  const catalogResponse = await fetch(site + '/api/catalog/spring');
  directory = new Directory(await catalogResponse.json());
});

after(() => {
  server?.closeAllConnections();
  return new Promise((resolve) => server ? server.close(resolve) : resolve());
});

test('a short-read prefix carries complete, verifiable notes before the raster', () => {
  const entry = spring.directory.at(2);
  assert.equal(entry.id, 'N-02');
  const prefix = spring.bytes.subarray(entry.start, entry.start + CUT_BYTES);
  const info = inspectSheetPrefix(prefix);
  assert.ok(info);
  assert.equal(info.notesComplete, true);
  assert.ok(info.notes, 'the notes JSON validates from the prefix');
  assert.equal(info.notes.stations.length, 6);
  assert.match(info.notes.paragraphs.join(''), /潮尺横断两岸同时复测/);
  assert.equal(info.notesEnd, 32 + info.notesLength);
  assert.equal(info.pixelsReceived, CUT_BYTES - info.notesEnd);
  assert.equal(info.pixelsComplete, false);

  const beforeNotes = inspectSheetPrefix(prefix.subarray(0, info.notesEnd - 1));
  assert.equal(beforeNotes.notesComplete, false);
  assert.equal(beforeNotes.notes, null);

  const headerOnly = inspectSheetPrefix(spring.bytes.subarray(entry.start, entry.start + 32));
  assert.equal(headerOnly.notesComplete, false);
  assert.equal(headerOnly.notes, null);
  assert.equal(inspectSheetPrefix(spring.bytes.subarray(entry.start, entry.start + 10)), null);

  const full = inspectSheetPrefix(spring.bytes.subarray(entry.start, entry.end + 1));
  assert.equal(full.notesComplete, true);
  assert.equal(full.pixelsComplete, true);
  assert.equal(full.pixelsReceived, entry.bytes - info.notesEnd);
});

test('PageStore keeps the prefix and the retry requests only the missing tail', async () => {
  const entry = directory.get('N-02');
  const trace = new TraceBook(() => {});
  const address = site + '/binary/spring.rfv?' + new URLSearchParams({ line: 'short', run: 'resume-node-test-1' });
  const volume = new HttpVolume({ directory, trace, address, line: 'short' });
  const store = new PageStore(volume, () => {});

  const first = await store.open(entry, '阅读窗');
  assert.equal(first, null);
  const interrupted = store.state(entry.id);
  assert.equal(interrupted.state, 'error');
  assert.match(interrupted.error, /交付连接提前关闭/);
  assert.ok(interrupted.partial, 'the retained partial payload is stored');
  assert.equal(interrupted.partial.received, CUT_BYTES);
  assert.equal(interrupted.partial.total, entry.bytes);
  assert.ok(interrupted.partial.notesPage, 'the body is recovered from the prefix');
  assert.equal(interrupted.partial.notesPage.notes.stations.length, 6);
  const partialNotes = store.notesPage(entry.id);
  assert.equal(partialNotes.entry.id, 'N-02');

  const resumed = await store.open(entry, '重读', { retry: true });
  assert.ok(resumed, 'the tail-only resume completes the page');
  assert.equal(store.state(entry.id).state, 'ready');
  assert.equal(resumed.pixels.length, resumed.width * resumed.height);
  assert.match(resumed.notes.paragraphs.join(''), /潮尺横断两岸同时复测/);

  const rows = trace.snapshot().filter((row) => row.item === 'N-02');
  assert.equal(rows.length, 2);
  const [cutRow, tailRow] = rows;
  assert.equal(cutRow.range, entry.range);
  assert.equal(cutRow.state, 'error');
  assert.equal(cutRow.status, 206);
  assert.equal(cutRow.bytes, CUT_BYTES);
  assert.equal(cutRow.useful, CUT_BYTES, 'retained bytes are accounted as useful');
  assert.match(cutRow.error, /交付连接提前关闭/);

  const tailStart = entry.start + CUT_BYTES;
  const tailLength = entry.end - tailStart + 1;
  assert.equal(tailRow.range, 'bytes=' + tailStart + '-' + entry.end);
  assert.equal(tailRow.state, 'complete');
  assert.equal(tailRow.status, 206);
  assert.equal(tailRow.responseRange, 'bytes ' + tailStart + '-' + entry.end + '/' + directory.size);
  assert.equal(tailRow.bytes, tailLength);
  assert.equal(tailRow.useful, tailLength);
  assert.equal(CUT_BYTES + tailLength, entry.bytes, 'the two responses never double-count page bytes');

  // The early body handoff packet marks the image as pending and still checks.
  const packet = makeHandoff(directory, [entry], [], 'window', [partialNotes]);
  assert.deepEqual(packet.count, { requested: 1, included: 1, missing: 0 });
  assert.equal(packet.imagePending.length, 1);
  const sheet = packet.sheets[0];
  assert.equal(sheet.id, 'N-02');
  assert.equal(sheet.imageDelivered, false);
  assert.equal(sheet.raster.delivered, false);
  assert.match(sheet.delivery.note, /图件尚未交付/);
  assert.match(sheet.text.paragraphs.join(''), /潮尺横断两岸同时复测/);
  const verdict = checkHandoff(packet, directory);
  assert.equal(verdict.accepted, 0);
  assert.equal(verdict.imagePending, 1);
  assert.deepEqual(verdict.rows.map((row) => row.code), ['image-pending']);

  const pendingMarkdown = sheetMarkdown(directory, partialNotes, { imageDelivered: false });
  assert.match(pendingMarkdown, /潮尺横断两岸同时复测/);
  assert.match(pendingMarkdown, /图件尚未交付/);

  const fullPage = decodeSheet(spring.bytes.subarray(entry.start, entry.end + 1), entry);
  const fullMarkdown = sheetMarkdown(directory, fullPage);
  assert.doesNotMatch(fullMarkdown, /图件尚未交付/);
  const fullPacket = makeHandoff(directory, [entry], [fullPage], 'window');
  assert.equal(checkHandoff(fullPacket, directory).rows[0].code, 'checked');
});
