import { HttpError } from '../http-error.mjs';

export function readBody(req, { maxBytes = 4096, empty = {} } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > maxBytes) {
        fail(new HttpError(413, 'body_too_large', 'request body too large'));
        req.removeAllListeners('data');
        req.resume();
        return;
      }
      chunks.push(bytes);
    });
    req.on('end', () => {
      if (settled) return;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) {
        settled = true;
        resolve(empty);
        return;
      }
      try {
        const value = JSON.parse(text);
        settled = true;
        resolve(value);
      } catch {
        fail(new HttpError(400, 'invalid_json', 'invalid JSON body'));
      }
    });
    req.on('error', fail);
  });
}
