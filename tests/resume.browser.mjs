
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createFolioServer, listenLocal } from '../origin/http.mjs';
import { browserExecutable } from './browser-env.mjs';

const built = (relative) => fileURLToPath(new URL('../dist/' + relative, import.meta.url));
const N02_FULL = 'bytes=75520-147182';
const N02_TAIL = 'bytes=87808-147182';

let browser;
let server;
let site;

before(async () => {
  server = await createFolioServer({ siteRoot: built('site/'), dataRoot: built('data/') });
  site = await listenLocal(server);
  browser = await chromium.launch({ executablePath: browserExecutable(), headless: true });
  console.log('Chromium ' + browser.version());
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function wireRows(run) {
  const response = await fetch(site + '/api/wire?run=' + encodeURIComponent(run));
  assert.equal(response.status, 200);
  return response.json();
}

async function waitForWireRow(run, requested, predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await wireRows(run);
    const row = rows.find((candidate) => candidate.requested === requested && predicate(candidate));
    if (row) return row;
    if (Date.now() > deadline) {
      const all = await wireRows(run);
      throw new assert.AssertionError({
        message: 'timed out waiting for wire row ' + requested + '; rows='
          + JSON.stringify(all.map((row) => ({ requested: row.requested, sent: row.sent, state: row.state }))),
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
}

test('short line preserves the prefix, hands off notes early and resumes with the tail only', async () => {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(site + '/');
    await page.locator('.sheet[data-state="ready"]').first().waitFor();

    await page.locator('#line').selectOption('short');
    const card = page.locator('.sheet[data-sheet="N-02"][data-state="error"]');
    await card.waitFor();
    assert.match(await card.textContent(), /交付连接提前关闭/);
    await card.locator('button[data-action="notes"]').waitFor();
    assert.equal(await card.getAttribute('data-partial'), 'notes-ready');
    assert.match(await card.textContent(), /图件尚未交付/);
    assert.match(await card.textContent(), /已保住本页连续字节 12\.0 KiB／70\.0 KiB/);

    // 1) The body is downloadable before the image is补齐.
    const notesDownloadPromise = page.waitForEvent('download');
    await card.getByRole('button', { name: '正文交接' }).click();
    const notesDownload = await notesDownloadPromise;
    assert.match(notesDownload.suggestedFilename(), /N-02\.md$/);
    const notesText = await readFile(await notesDownload.path(), 'utf8');
    assert.match(notesText, /潮尺横断两岸同时复测/);
    assert.match(notesText, /图件尚未交付/);

    // 2) The window handoff packet carries the verified text with an explicit
    //    image-not-delivered annotation and passes the checker as image-pending.
    await page.waitForFunction(() => !document.getElementById('handoff-window').disabled);
    const handoffDownloadPromise = page.waitForEvent('download');
    await page.locator('#handoff-window').click();
    const handoffDownload = await handoffDownloadPromise;
    const handoffPath = await handoffDownload.path();
    const handoffBuffer = await readFile(handoffPath);
    const packet = JSON.parse(handoffBuffer.toString('utf8'));
    assert.deepEqual(packet.count, { requested: 3, included: 3, missing: 0 });
    assert.equal(packet.imagePending.length, 1);
    assert.equal(packet.imagePending[0].id, 'N-02');
    const n02 = packet.sheets.find((sheet) => sheet.id === 'N-02');
    assert.ok(n02, 'N-02 text is included in the handoff sheets');
    assert.equal(n02.imageDelivered, false);
    assert.equal(n02.raster.delivered, false);
    assert.equal(n02.raster.width, 320);
    assert.match(n02.delivery.note, /图件尚未交付/);
    assert.equal(n02.delivery.retainedBytes, 12288);
    assert.match(n02.text.paragraphs.join(''), /潮尺横断两岸同时复测/);
    for (const id of ['N-01', 'N-03']) {
      const other = packet.sheets.find((sheet) => sheet.id === id);
      assert.ok(other);
      assert.equal(other.imageDelivered, true);
      assert.equal(other.raster.delivered, true);
    }

    await page.locator('#check-file').setInputFiles({
      name: handoffDownload.suggestedFilename(),
      mimeType: 'application/json',
      buffer: handoffBuffer,
    });
    await page.locator('#handoff-check [data-check="image-pending"]').first().waitFor();
    assert.equal(await page.locator('#handoff-check [data-check="image-pending"]').count(), 1);
    assert.equal(await page.locator('#handoff-check [data-check="checked"]').count(), 2);
    assert.match(await page.locator('#handoff-check .small').first().textContent(), /图件待补 1/);

    // 3) Re-reading keeps the prefix and requests only the missing tail; the
    //    page then decodes, verifies and draws as usual.
    const run = await page.locator('#viewport').getAttribute('data-run');
    assert.ok(/^[a-zA-Z0-9-]{1,78}$/.test(run));
    await card.getByRole('button', { name: '重读该页' }).click();
    await page.locator('.sheet[data-sheet="N-02"][data-state="ready"] figure canvas').waitFor();
    const canvasWidth = await page.locator('.sheet[data-sheet="N-02"] canvas').evaluate((node) => node.width);
    assert.equal(canvasWidth, 320);
    assert.match(
      await page.locator('.sheet[data-sheet="N-02"] .sheet-details').textContent(),
      /潮尺横断两岸同时复测/,
    );

    const cutRow = await waitForWireRow(run, N02_FULL, (row) => row.state === 'shortened');
    assert.equal(cutRow.sent, 12288);
    assert.equal(cutRow.status, 206);
    assert.equal(cutRow.contentRange, 'bytes 75520-147182/5560308');

    const tailRow = await waitForWireRow(run, N02_TAIL, (row) => row.state === 'finished');
    assert.equal(tailRow.sent, 59375);
    assert.equal(tailRow.status, 206);
    assert.equal(tailRow.contentRange, 'bytes 87808-147182/5560308');

    const rows = await wireRows(run);
    assert.equal(rows.filter((row) => row.requested === N02_FULL).length, 1,
      'the full page range is requested exactly once (the initial cut)');
    assert.equal(rows.filter((row) => row.requested === N02_TAIL).length, 1);

    // After recovery a fresh window handoff has no pending image.
    const finalHandoffPromise = page.waitForEvent('download');
    await page.locator('#handoff-window').click();
    const finalHandoff = await finalHandoffPromise;
    const finalPacket = JSON.parse((await readFile(await finalHandoff.path(), 'utf8')));
    assert.equal(finalPacket.count.included, 3);
    assert.equal(finalPacket.imagePending.length, 0);
    assert.ok(finalPacket.sheets.every((sheet) => sheet.imageDelivered === true));

    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
