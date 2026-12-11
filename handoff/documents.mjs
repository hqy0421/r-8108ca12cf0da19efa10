
function safeFilename(value) {
  return value.trim().replace(/[^a-zA-Z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'folio';
}

export function fileName(directory, context, extension) {
  const prefix = safeFilename(directory.id);
  return [prefix, safeFilename(context)].join('-') + '.' + extension;
}

function sheetRecord(page, options = {}) {
  const { entry, notes, width, height } = page;
  const imageDelivered = options.imageDelivered !== false;
  const record = {
    id: entry.id,
    label: entry.label,
    title: entry.title,
    position: entry.ordinal,
    sector: entry.sector,
    sheetAddress: { start: entry.start, end: entry.end, checksum: entry.checksum },
    raster: { width, height, delivered: imageDelivered },
    imageDelivered,
    text: {
      summary: notes.summary,
      scale: notes.scale,
      waterLevel: notes.waterLevel,
      paragraphs: notes.paragraphs,
      stations: notes.stations,
    },
  };
  if (!imageDelivered) {
    record.delivery = {
      state: 'text-only',
      imageDelivered: false,
      note: '图件尚未交付：断开前仅保住本页开头的连续字节，正文已完整并通过格式核实；栅格后段补齐出图前可先交接正文。',
      retainedBytes: options.retainedBytes ?? page.retainedBytes ?? null,
      pageBytes: entry.bytes,
    };
  }
  return record;
}

export function makeHandoff(directory, requested, ready, context, partialNotes = []) {
  const byId = new Map(ready.map((page) => [page.entry.id, page]));
  const partialById = new Map(partialNotes.map((page) => [page.entry.id, page]));
  const included = [];
  const missing = [];
  for (const entry of requested) {
    const page = byId.get(entry.id);
    if (page) {
      included.push(sheetRecord(page));
      continue;
    }
    const partialPage = partialById.get(entry.id);
    if (partialPage) {
      // The body was recovered and verified from a retained prefix even though
      // the raster tail (and therefore the image) has not been delivered.
      included.push(sheetRecord(partialPage, { imageDelivered: false }));
      continue;
    }
    missing.push({ id: entry.id, label: entry.label, title: entry.title, position: entry.ordinal });
  }
  const imagePending = included
    .filter((sheet) => sheet.imageDelivered === false)
    .map((sheet) => ({
      id: sheet.id,
      label: sheet.label,
      position: sheet.position,
      note: sheet.delivery.note,
    }));
  return {
    format: 'range-folio-handoff-1',
    context,
    created: new Date().toISOString(),
    volume: directory.brief(),
    count: { requested: requested.length, included: included.length, missing: missing.length },
    // Explicit packet-level annotation: these sheets carry verified text but
    // their raster image has not been delivered yet.
    imagePending,
    sheets: included,
    missing,
  };
}

function escapeMd(text) {
  return String(text).replace(/[\\|*_`]/gu, '\\$&').replace(/\r?\n/gu, ' ');
}

function stationLine(station) {
  return '| ' + escapeMd(station.name) + ' | '
    + station.x + ', ' + station.y + ' | '
    + station.depth.toFixed(2) + ' | '
    + escapeMd(station.note) + ' |';
}

export function sheetMarkdown(directory, page, { imageDelivered = true } = {}) {
  const { notes, entry } = page;
  const lines = [
    '# ' + escapeMd(entry.label + ' ' + entry.title),
    '',
    '- ' + escapeMd(directory.title + ' ' + directory.edition + ' · ' + directory.surveyDate),
    '- 卷内位置 ' + entry.ordinal + ' · ' + escapeMd(entry.sector),
    '- 比例 ' + escapeMd(notes.scale) + ' · ' + escapeMd(notes.waterLevel),
    '',
  ];
  if (!imageDelivered) {
    lines.push(
      '> **交付状态：正文已完整并通过格式核实；本页栅格图件尚未交付，暂时不能出图。**',
      '> 本交接件仅含正文与测点；重读该页会保留已收到的连续字节，只补取同一页欠缺的后段，收齐后再下载图件。',
      '',
    );
  }
  lines.push(
    escapeMd(notes.summary),
    '',
    ...notes.paragraphs.flatMap((paragraph) => [escapeMd(paragraph), '']),
    '## 测点登记',
    '',
    '| 测点 | 图内坐标（像素） | 水深 m | 备注 |',
    '| --- | --- | ---: | --- |',
    ...notes.stations.map(stationLine),
    '',
    '页体指纹 ' + entry.checksum,
    '',
  );
  return lines.join('\n');
}

export function sendDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 15_000);
}

export function downloadHandoff(packet, directory) {
  const content = JSON.stringify(packet, null, 2) + '\n';
  sendDownload(new Blob([content], { type: 'application/json' }), fileName(directory, packet.context, 'json'));
}

export function downloadSheetNotes(directory, page, options = {}) {
  const blob = new Blob([sheetMarkdown(directory, page, options)], { type: 'text/markdown;charset=utf-8' });
  sendDownload(blob, fileName(directory, page.entry.id, 'md'));
}
