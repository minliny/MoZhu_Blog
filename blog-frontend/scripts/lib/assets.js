'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { sha256 } = require('./utils');

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect x="0.75" y="0.75" width="30.5" height="30.5" rx="6" fill="#f5f0eb" stroke="#d6d3d1" stroke-width="1.2"/>
  <path d="M18.2 27C17.8 22.8 18 20.5 18.2 19.6M18.4 17.5C18.6 14 18.8 11.4 19 9.8M19.2 7.6C19.5 5.4 19.8 4 20.1 2.8" fill="none" stroke="#272421" stroke-width="2.2" stroke-linecap="round"/>
  <path d="M18.3 18.5 12.2 14.8M19.1 8.8 13.6 6.2M18.9 13.4 23.8 10.6" fill="none" stroke="#272421" stroke-width="1.35" stroke-linecap="round"/>
  <path d="M12.2 14.8C10 13.6 7.5 14 5.5 15.8C8 16.4 10.4 16 12.2 14.8Z" fill="#272421"/>
  <path d="M13.6 6.2C11.4 5 9 5.3 7.2 7C9.6 7.6 11.8 7.3 13.6 6.2Z" fill="#272421"/>
  <path d="M23.8 10.6C25.8 9.2 27.6 9.5 28.8 11.2C26.8 11.8 25.1 11.5 23.8 10.6Z" fill="#272421"/>
</svg>`;
const FAVICON_VERSION = sha256(FAVICON_SVG).slice(0, 8);

/** Inspect image file headers (PNG, GIF, WebP, JPEG) for intrinsic dimensions. */
function readImageDimensions(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const buffer = fs.readFileSync(filePath);
  if (buffer.length < 10) return null;

  // PNG: 8-byte signature + IHDR chunk
  if (buffer.length >= 24 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // GIF: GIF87a / GIF89a
  const header6 = buffer.subarray(0, 6).toString('ascii');
  if (header6 === 'GIF87a' || header6 === 'GIF89a') {
    const width = buffer.readUInt16LE(6);
    const height = buffer.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // WebP: RIFF....WEBP
  if (buffer.length >= 30 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    const chunkId = buffer.subarray(12, 16).toString('ascii');
    if (chunkId === 'VP8 ' && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
      const width = buffer.readUInt16LE(26) & 0x3fff;
      const height = buffer.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunkId === 'VP8L' && buffer[20] === 0x2f) {
      const bits = buffer.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunkId === 'VP8X') {
      const width = 1 + buffer.readUIntLE(24, 3);
      const height = 1 + buffer.readUIntLE(27, 3);
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }

  // JPEG: SOI (FF D8) + SOF marker scan
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= buffer.length) {
      while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
      if (offset >= buffer.length) break;
      const marker = buffer[offset];
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 2 > buffer.length) break;
      const length = buffer.readUInt16BE(offset);
      if (length < 2 || offset + length > buffer.length) break;
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof && length >= 7) {
        const height = buffer.readUInt16BE(offset + 3);
        const width = buffer.readUInt16BE(offset + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += length;
    }
  }

  return null;
}

/** Resolve and cache intrinsic dimensions for local content-addressed media files. */
function resolveMediaDimensions(rawValue, contentDir, cache) {
  const value = String(rawValue || '').trim();
  const mediaMatch = value.match(/^(?:\.\.\/)?media\/([a-f0-9]{64}\.[a-z0-9]+)$/i);
  if (!mediaMatch) return null;
  const mediaName = mediaMatch[1];
  if (cache && cache.has(mediaName)) return cache.get(mediaName);
  const sourcePath = path.join(contentDir, 'media', mediaName);
  const dimensions = readImageDimensions(sourcePath);
  if (cache) cache.set(mediaName, dimensions);
  return dimensions;
}

/** Minify CSS while preserving string literals and url() tokens. */
function minifyCss(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let pendingSpace = false;

  const pushSpaceIfNeeded = (nextChar) => {
    if (!pendingSpace || !out) return;
    const prevChar = out[out.length - 1];
    if ('{};,'.includes(prevChar) || prevChar === ':' || '{};,'.includes(nextChar)) {
      pendingSpace = false;
      return;
    }
    out += ' ';
    pendingSpace = false;
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      pendingSpace = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      pushSpaceIfNeeded(ch);
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (source[j] === '\\') { j += 2; continue; }
        if (source[j] === quote) { j += 1; break; }
        j += 1;
      }
      out += source.slice(i, j);
      i = j;
      continue;
    }

    if (source.slice(i, i + 4).toLowerCase() === 'url(') {
      pushSpaceIfNeeded('u');
      let j = i + 4;
      let innerQuote = null;
      while (j < len) {
        const c = source[j];
        if (innerQuote) {
          if (c === '\\') { j += 2; continue; }
          if (c === innerQuote) innerQuote = null;
        } else if (c === '"' || c === "'") {
          innerQuote = c;
        } else if (c === ')') {
          j += 1;
          break;
        }
        j += 1;
      }
      out += source.slice(i, j);
      i = j;
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      pendingSpace = true;
      i += 1;
      continue;
    }

    if (ch === '{' || ch === '}' || ch === ';' || ch === ',') {
      pendingSpace = false;
      if (ch === '}' && out.endsWith(';')) {
        out = out.slice(0, -1);
      }
      out += ch;
      i += 1;
      continue;
    }

    pushSpaceIfNeeded(ch);
    out += ch;
    i += 1;
  }

  return out.trim();
}

function canStartRegex(prevToken) {
  if (!prevToken) return true;
  if ('=([{,;:!&|?~+-*/%^<>'.includes(prevToken)) return true;
  return /^(?:return|throw|case|typeof|void|delete|in|instanceof|new|else|do|yield|await|of)$/.test(prevToken);
}

/** Strip JS comments while respecting string, template, and regex literals. */
function stripJsComments(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let prevToken = '';
  const templateBraceStack = [];

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1].inText) {
      if (ch === '\\') {
        out += source.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '$' && next === '{') {
        out += '${';
        templateBraceStack[templateBraceStack.length - 1].inText = false;
        templateBraceStack[templateBraceStack.length - 1].depth = 1;
        prevToken = '{';
        i += 2;
        continue;
      }
      if (ch === '`') {
        out += '`';
        templateBraceStack.pop();
        prevToken = '`';
        i += 1;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (source[j] === '\\') { j += 2; continue; }
        if (source[j] === quote) { j += 1; break; }
        j += 1;
      }
      out += source.slice(i, j);
      prevToken = quote;
      i = j;
      continue;
    }

    if (ch === '`') {
      out += '`';
      templateBraceStack.push({ inText: true, depth: 0 });
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i + 2);
      i = end === -1 ? len : end;
      continue;
    }

    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      if (out && !/\s$/.test(out)) out += ' ';
      continue;
    }

    if (ch === '/' && canStartRegex(prevToken)) {
      let j = i + 1;
      let inClass = false;
      while (j < len) {
        const c = source[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { j += 1; break; }
        else if (c === '\n') break;
        j += 1;
      }
      while (j < len && /[a-z]/i.test(source[j])) j += 1;
      out += source.slice(i, j);
      prevToken = '/';
      i = j;
      continue;
    }

    if (templateBraceStack.length > 0) {
      const top = templateBraceStack[templateBraceStack.length - 1];
      if (ch === '{') top.depth += 1;
      else if (ch === '}') {
        top.depth -= 1;
        if (top.depth === 0) {
          top.inText = true;
          out += '}';
          prevToken = '}';
          i += 1;
          continue;
        }
      }
    }

    if (/[a-zA-Z0-9_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[a-zA-Z0-9_$]/.test(source[j])) j += 1;
      const word = source.slice(i, j);
      out += word;
      prevToken = word;
      i = j;
      continue;
    }

    if (!/\s/.test(ch)) {
      prevToken = ch;
    }
    out += ch;
    i += 1;
  }

  return out;
}

/** Compact JS source and validate syntax via vm.Script. */
function minifyJs(source, filename = 'bundle.js') {
  const stripped = stripJsComments(source);
  const compact = stripped
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
  new vm.Script(compact, { filename });
  return compact;
}

module.exports = {
  FAVICON_SVG,
  FAVICON_VERSION,
  readImageDimensions,
  resolveMediaDimensions,
  minifyCss,
  canStartRegex,
  stripJsComments,
  minifyJs,
};
