
import { readableBytes } from './measure.mjs';

export function sectorCoverage(directory, store) {
  const sectors = new Map();
  for (const entry of directory.pages) {
    const sector = sectors.get(entry.sector) ?? {
      label: entry.sector,
      sheetCount: 0,
      readyCount: 0,
      dataBytes: 0,
      coveredBytes: 0,
      cells: [],
    };
    const record = store.state(entry.id);
    const { state, error } = record;
    sector.sheetCount += 1;
    sector.dataBytes += entry.bytes;
    if (state === 'ready') {
      sector.readyCount += 1;
      sector.coveredBytes += entry.bytes;
    }
    sector.cells.push({
      entry,
      state,
      error,
      partial: Boolean(record.partial),
      notesReady: Boolean(record.partial?.notesPage),
      target: String(entry.ordinal),
    });
    sectors.set(entry.sector, sector);
  }
  return [...sectors.values()];
}

export function coverageSummary(sector) {
  return sector.readyCount + '／' + sector.sheetCount + ' 页可读，'
    + readableBytes(sector.coveredBytes) + '／' + readableBytes(sector.dataBytes);
}

export function coveredBy(sector, selection) {
  switch (selection) {
    case 'ready':
      return sector.cells.filter((cell) => cell.state === 'ready');
    case 'pending':
      return sector.cells.filter((cell) => cell.state !== 'ready');
    default:
      return sector.cells;
  }
}

export function sectionHint(cell, labels) {
  const { entry, state, error, partial } = cell;
  const status = labels[state] ?? state;
  return entry.title + ' · 卷内第 ' + entry.ordinal + ' 张 · ' + status
    + (partial ? '（已保住部分连续字节，可续读）' : '') + (error ? ' · ' + error : '');
}
