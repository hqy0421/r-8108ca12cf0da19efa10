
import { decodeSheet, inspectSheetPrefix } from '../folio/sheet.mjs';
import { PartialDeliveryError } from './http-reader.mjs';

const missing = Object.freeze({ state: 'cold', page: null, error: '', partial: null });

function describePartial(entry, bytes) {
  const info = inspectSheetPrefix(bytes);
  const notesPage = info?.notes
    ? {
        entry,
        notes: info.notes,
        width: info.width,
        height: info.height,
        retainedBytes: bytes.length,
        totalBytes: entry.bytes,
      }
    : null;
  return {
    // Contiguous page-relative bytes already received and still belonging to
    // this exact page; the next read may resume at bytes.length.
    bytes,
    received: bytes.length,
    total: entry.bytes,
    notesComplete: Boolean(info?.notes),
    notesError: info?.notesError ?? '',
    width: info?.width ?? null,
    height: info?.height ?? null,
    pixelsReceived: info?.pixelsReceived ?? 0,
    notesPage,
  };
}

export class PageStore {
  constructor(volume, notify) {
    this.volume = volume;
    this.notify = notify;
    this.states = new Map();
    this.pending = new Map();
    this.scope = new AbortController();
  }

  state(id) {
    return this.states.get(id) ?? missing;
  }

  ready(id) {
    return this.state(id).page;
  }

  // A fully decoded page, or the verified notes-only page recovered from a
  // retained prefix before the raster tail has arrived.
  notesPage(id) {
    const record = this.state(id);
    if (record.state === 'ready' && record.page) {
      return record.page;
    }
    return record.partial?.notesPage ?? null;
  }

  loaded() {
    return [...this.states.values()]
      .filter((record) => record.state === 'ready')
      .map((record) => record.page)
      .sort((first, second) => first.entry.ordinal - second.entry.ordinal);
  }

  set(id, state, page = null, error = '', partial = null) {
    this.states.set(id, { state, page, error, partial });
    this.notify();
  }

  clear() {
    this.scope.abort();
  }

  open(entry, owner, { retry = false } = {}) {
    const existing = this.state(entry.id);
    if (existing.state === 'ready') {
      return Promise.resolve(existing.page);
    }
    if (this.pending.has(entry.id)) {
      return this.pending.get(entry.id);
    }
    if (existing.state === 'error' && !retry) {
      return Promise.resolve(null);
    }
    // A retained prefix turns even an explicit retry into a tail-only resume.
    const prefix = existing.partial?.bytes ?? null;
    const read = this.read(entry, owner, prefix);
    this.pending.set(entry.id, read);
    return read;
  }

  async read(entry, owner, prefix = null) {
    const prior = this.state(entry.id);
    const retained = prefix ?? prior.partial?.bytes ?? null;
    this.set(entry.id, 'reading', null, prior.error || '', prior.partial ?? null);
    try {
      const raw = await this.volume.read(entry, owner, { signal: this.scope.signal, prefix: retained });
      const page = decodeSheet(raw, entry);
      this.set(entry.id, 'ready', page);
      return page;
    } catch (error) {
      if (error instanceof PartialDeliveryError && error.prefix?.length) {
        this.set(entry.id, 'error', null, error.message, describePartial(entry, error.prefix));
        return null;
      }
      // A later failure (or a request with no salvageable bytes) must not throw
      // away a prefix that was already kept for this page.
      this.set(entry.id, 'error', null, error.message, prior.partial ?? null);
      return null;
    } finally {
      this.pending.delete(entry.id);
    }
  }
}
