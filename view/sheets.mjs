
import { stateLabels, readableBytes } from '../bench/measure.mjs';
import { button, element } from './dom.mjs';
import { drawMap } from './draw.mjs';

function stationNode(station) {
  return element('li', {}, [
    element('strong', { text: station.name }),
    element('div', { text: station.depth.toFixed(2) + ' m' }),
    element('div', { text: station.note }),
  ]);
}

function sheetBody(page) {
  const description = [
    element('p', { text: page.notes.summary, dataset: { paragraph: 0 } }),
    ...page.notes.paragraphs.map((text, index) => element('p', {
      text,
      dataset: { paragraph: index + 1 },
    })),
  ];
  const canvas = element('canvas', {
    role: 'img',
    'aria-label': page.entry.title + '测绘栅格',
  });
  drawMap(canvas, page);
  const figure = element('figure', {}, [
    canvas,
    element('figcaption', {
      text: '测绘栅格 ' + page.width + ' × ' + page.height + ' · 标称比例 ' + page.notes.scale,
    }),
  ]);
  const list = element('ul', { className: 'station-list' }, page.notes.stations.map(stationNode));
  return element('div', { className: 'sheet-details' }, [
    ...description,
    figure,
    element('p', { text: page.notes.waterLevel }),
    list,
  ]);
}

// Text-only view for a page whose notes were fully recovered and validated from
// the retained prefix while the raster tail is still missing.
function notesBody(notesPage, partial) {
  const description = [
    element('p', { text: notesPage.notes.summary, dataset: { paragraph: 0 } }),
    ...notesPage.notes.paragraphs.map((text, index) => element('p', {
      text,
      dataset: { paragraph: index + 1 },
    })),
  ];
  const pending = element('div', { className: 'image-pending' }, [
    element('strong', { text: '图件尚未交付' }),
    element('p', {
      text: '本页正文已完整并核实，可先点“正文交接”下载；已保留前 '
        + readableBytes(partial.received) + ' 连续字节，重读只补取同一页欠缺的后段，收齐后照常出图。',
    }),
  ]);
  const list = element('ul', { className: 'station-list' }, notesPage.notes.stations.map(stationNode));
  return element('div', { className: 'sheet-details sheet-notes-only' }, [
    ...description,
    pending,
    element('p', { text: notesPage.notes.waterLevel }),
    list,
  ]);
}

function createSheet(entry) {
  const actions = element('div', { className: 'sheet-actions' });
  const heading = element('div', {}, [
    element('h3', { text: entry.label + ' · ' + entry.title }),
    element('p', { text: '卷内第 ' + entry.ordinal + ' 张 · ' + entry.sector, className: 'small' }),
  ]);
  const body = element('div');
  const root = element('article', {
    className: 'sheet',
    dataset: { sheet: entry.id, ordinal: entry.ordinal },
  }, [element('header', {}, [heading, actions]), body]);
  return { root, actions, body, state: undefined, page: null, error: '', partialKey: '' };
}

function partialKey(record) {
  return record.partial
    ? record.partial.received + ':' + (record.partial.notesPage ? 'notes' : 'bytes')
    : '';
}

function showSheet(slot, entry, record, mode) {
  slot.root.dataset.mode = mode;
  const signature = partialKey(record);
  if (slot.state === record.state && slot.page === record.page
      && slot.error === record.error && slot.partialKey === signature) {
    return;
  }
  slot.root.dataset.state = record.state;
  if (record.partial) {
    slot.root.dataset.partial = record.partial.notesPage ? 'notes-ready' : 'bytes';
  } else {
    delete slot.root.dataset.partial;
  }
  slot.state = record.state;
  slot.page = record.page;
  slot.error = record.error;
  slot.partialKey = signature;
  const actions = [button('复制定位', 'link', entry.id)];
  if (record.page) {
    actions.push(button('正文交接', 'notes', entry.id), button('下载图件', 'image', entry.id));
    slot.body.replaceChildren(sheetBody(record.page));
  } else {
    const reason = record.error ? ' · ' + record.error : '';
    const status = element('p', {
      className: 'sheet-status',
      text: stateLabels[record.state] + reason,
    });
    const children = [status];
    if (record.partial) {
      const partial = record.partial;
      children.push(element('p', {
        className: 'sheet-partial-progress small',
        text: '已保住本页连续字节 ' + readableBytes(partial.received) + '／' + readableBytes(partial.total)
          + (partial.notesComplete ? '；正文已完整并核实，可先交接' : '；正文尚未收齐'),
      }));
      if (partial.notesPage) {
        children.push(notesBody(partial.notesPage, partial));
      }
    }
    slot.body.replaceChildren(...children);
    if (record.state === 'error') {
      // The body handoff entry exists as soon as the recovered notes verify,
      // even though the image is not ready.
      if (record.partial?.notesPage) {
        actions.push(button('正文交接', 'notes', entry.id));
      }
      actions.push(button('重读该页', 'retry', entry.id));
    }
  }
  slot.actions.replaceChildren(...actions);
}

export class SheetsPane {
  constructor(root) {
    this.root = root;
    this.slots = new Map();
    this.session = null;
    this.windowKey = 0;
  }

  sync(desk) {
    if (!desk.window) return;
    const entries = desk.window.entries();
    if (this.session !== desk.store || this.windowKey !== desk.lifecycle) {
      const prior = this.session === desk.store ? this.slots : new Map();
      this.session = desk.store;
      this.windowKey = desk.lifecycle;
      this.slots = new Map(entries.map((entry) => [entry.id, prior.get(entry.id) ?? createSheet(entry)]));
      this.root.replaceChildren(...[...this.slots.values()].map((slot) => slot.root));
      this.root.scrollTop = 0;
    }
    for (const entry of entries) {
      showSheet(this.slots.get(entry.id), entry, desk.store.state(entry.id), desk.window.mode);
    }
  }

  canvas(id) {
    return this.slots.get(id)?.root.querySelector('canvas');
  }
}
