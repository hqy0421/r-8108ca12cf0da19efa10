
import { Directory } from '../folio/directory.mjs';
import { decodeJson, formatRange, parseContentRange } from '../folio/format.mjs';

export class DeliveryError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'DeliveryError';
  }
}

// Thrown when a page stream is cut after delivering a contiguous page prefix.
// `prefix` is the accumulated page-relative bytes the caller may keep and
// resume from; `segmentBytes` is what the failed response itself supplied.
export class PartialDeliveryError extends DeliveryError {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'PartialDeliveryError';
    this.prefix = options.prefix ?? null;
    this.segmentBytes = options.segmentBytes ?? 0;
  }
}

function mergeChunks(chunks, length) {
  const merged = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function concatBytes(parts) {
  const length = parts.reduce((total, part) => total + part.length, 0);
  return mergeChunks(parts, length);
}

async function fetchLocal(path, options) {
  return fetch(path, { cache: 'no-store', ...options });
}

export async function libraryOptions() {
  const response = await fetchLocal('/api/library');
  if (!response.ok) {
    throw new DeliveryError('本地卷库不可用');
  }
  return response.json();
}

async function readResponse(response, note, limit) {
  if (!response.body) {
    throw new DeliveryError('交付正文为空');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  let streamFailure = null;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      const chunk = result.value;
      note(chunk.byteLength);
      length += chunk.byteLength;
      if (length > limit) {
        await reader.cancel().catch(() => {});
        throw new DeliveryError('收到超出卷长的正文');
      }
      chunks.push(chunk);
    }
  } catch (error) {
    // A deliberately raised delivery error (for example the size guard) must
    // not be reinterpreted as a broken stream.
    if (error instanceof DeliveryError) {
      throw error;
    }
    streamFailure = error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released after cancel/error settlement.
    }
  }

  const merged = mergeChunks(chunks, length);
  if (streamFailure) {
    const failure = streamFailure instanceof TypeError
      ? new DeliveryError('交付连接提前关闭', { cause: streamFailure })
      : streamFailure;
    // Preserve the contiguous bytes that reached the script before the cut.
    failure.received = merged;
    throw failure;
  }
  return merged;
}

export async function openHttp({ edition, line, trace }) {
  const path = '/api/catalog/' + encodeURIComponent(edition);
  const row = trace.begin({ owner: '目录', item: edition, source: '目录 HTTP' });
  let directory;
  try {
    const response = await fetchLocal(path);
    trace.headers(row, response.status);
    if (!response.ok) {
      throw new DeliveryError('无法打开此版目录');
    }
    const bytes = await readResponse(response, (count) => trace.chunk(row, count), 512 * 1024);
    directory = new Directory(decodeJson(bytes, '目录'));
    trace.complete(row, bytes.length);
  } catch (error) {
    trace.fail(row, error);
    throw error;
  }
  const params = new URLSearchParams({ line, run: trace.key });
  const address = '/binary/' + encodeURIComponent(edition) + '.rfv?' + params;
  return new HttpVolume({ directory, trace, address, line });
}

export class HttpVolume {
  constructor({ directory, trace, address, line }) {
    this.directory = directory;
    this.trace = trace;
    this.address = address;
    this.kind = 'http';
    this.line = line;
  }

  // `prefix` is an already-received contiguous prefix of the page (page-relative
  // offsets 0..prefix.length-1). The request then asks only for the missing
  // tail and the two pieces are concatenated before checksum verification.
  async read(entry, owner, { signal, prefix } = {}) {
    const trace = this.trace;
    const retained = prefix instanceof Uint8Array && prefix.length > 0 && prefix.length < entry.bytes
      ? prefix
      : null;
    const have = retained ? retained.length : 0;
    const rangeHeader = have === 0 ? entry.range : formatRange(entry.start + have, entry.end);
    const segmentStart = entry.start + have;
    const segmentEnd = entry.end;
    const segmentLength = entry.bytes - have;
    const row = trace.begin({ owner, item: entry.id, source: '卷 HTTP', range: rangeHeader });
    let responseStart = null;
    try {
      const response = await fetchLocal(this.address, { headers: { Range: rangeHeader }, signal });
      const responseRange = response.headers.get('Content-Range');
      trace.headers(row, response.status, responseRange);
      if (response.status !== 200 && response.status !== 206) {
        await response.body?.cancel();
        throw new DeliveryError('服务端拒绝该页范围（HTTP ' + response.status + '）');
      }
      if (response.status === 206) {
        const parsed = parseContentRange(responseRange);
        if (!parsed || parsed.start !== segmentStart || parsed.end !== segmentEnd || parsed.size !== this.directory.size) {
          await response.body?.cancel();
          throw new DeliveryError('来源返回的地址与目录不符');
        }
        responseStart = parsed.start;
      } else {
        // A 200 carries the whole volume from file offset zero.
        responseStart = 0;
      }
      const body = await readResponse(response, (count) => trace.chunk(row, count), this.directory.size);
      let pageBytes;
      if (response.status === 206) {
        if (body.length !== segmentLength) {
          throw new DeliveryError('服务端正文提前结束');
        }
        pageBytes = retained ? concatBytes([retained, body]) : body;
      } else {
        if (body.length !== this.directory.size) {
          throw new DeliveryError('服务端正文提前结束');
        }
        pageBytes = body.slice(entry.start, entry.end + 1);
      }
      if (pageBytes.length !== entry.bytes) {
        throw new DeliveryError('页体拼装长度不符');
      }
      this.directory.verify(entry, pageBytes);
      // The trace row counts only this response's body; for a resume that is
      // the missing tail, not the whole page.
      trace.complete(row, response.status === 206 ? body.length : entry.bytes);
      return pageBytes;
    } catch (error) {
      const wrapped = error instanceof TypeError
        ? new DeliveryError('交付连接提前关闭', { cause: error })
        : error;
      const collected = wrapped.received;
      if (collected instanceof Uint8Array && collected.length > 0 && responseStart !== null) {
        const pageOffset = responseStart - entry.start;
        const endOffset = pageOffset + collected.length;
        let accumulated = null;
        if (pageOffset === have && retained) {
          // The failed response was exactly the requested missing tail.
          accumulated = concatBytes([retained, collected]);
        } else if (pageOffset === 0 && have === 0) {
          // The first request covered the whole page range.
          accumulated = collected;
        }
        if (accumulated && accumulated.length > 0 && accumulated.length < entry.bytes && endOffset <= entry.bytes) {
          const partial = new PartialDeliveryError('交付连接提前关闭', {
            prefix: accumulated,
            segmentBytes: collected.length,
            cause: wrapped.cause ?? wrapped,
          });
          trace.fail(row, partial, collected.length);
          throw partial;
        }
      }
      trace.fail(row, wrapped);
      throw wrapped;
    }
  }
}
