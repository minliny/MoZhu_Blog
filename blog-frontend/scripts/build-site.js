const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const matter = require('gray-matter');
const { marked } = require('marked');
const hljs = require('highlight.js');
const sanitizeHtml = require('sanitize-html');
const { computeContentFingerprint, computeGeneratorFingerprint, validatePublicationIdentity } = require('./publish-fingerprint');

const ROOT_DIR = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT_DIR, 'site.config.json');
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REQUIRED_FIELDS = ['title', 'date', 'excerpt'];
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect x="0.75" y="0.75" width="30.5" height="30.5" rx="6" fill="#f5f0eb" stroke="#d6d3d1" stroke-width="1.2"/>
  <path d="M18.2 27C17.8 22.8 18 20.5 18.2 19.6M18.4 17.5C18.6 14 18.8 11.4 19 9.8M19.2 7.6C19.5 5.4 19.8 4 20.1 2.8" fill="none" stroke="#272421" stroke-width="2.2" stroke-linecap="round"/>
  <path d="M18.3 18.5 12.2 14.8M19.1 8.8 13.6 6.2M18.9 13.4 23.8 10.6" fill="none" stroke="#272421" stroke-width="1.35" stroke-linecap="round"/>
  <path d="M12.2 14.8C10 13.6 7.5 14 5.5 15.8C8 16.4 10.4 16 12.2 14.8Z" fill="#272421"/>
  <path d="M13.6 6.2C11.4 5 9 5.3 7.2 7C9.6 7.6 11.8 7.3 13.6 6.2Z" fill="#272421"/>
  <path d="M23.8 10.6C25.8 9.2 27.6 9.5 28.8 11.2C26.8 11.8 25.1 11.5 23.8 10.6Z" fill="#272421"/>
</svg>`;
const FAVICON_VERSION = crypto.createHash('sha256').update(FAVICON_SVG).digest('hex').slice(0, 8);

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!['--content', '--output', '--site-url', '--identity'].includes(flag)) {
      throw new Error(`Unknown build option: ${flag}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    options[flag.slice(2)] = value;
    index += 1;
  }
  return options;
}

function resolveFromRoot(value) {
  return path.isAbsolute(value) ? value : path.resolve(ROOT_DIR, value);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeXml(value) {
  return escapeHtml(value).replace(/&#39;/g, '&apos;');
}

function decodeHtmlEntities(value) {
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: '\'',
    nbsp: ' ',
  };
  return String(value ?? '').replace(/&(#(?:x[0-9a-f]+|\d+)|[a-z]+);/gi, (match, entity) => {
    if (entity[0] !== '#') {
      return named[entity.toLowerCase()] ?? match;
    }
    const isHex = entity[1]?.toLowerCase() === 'x';
    const codePoint = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
    if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return '';
    try {
      return String.fromCodePoint(codePoint);
    } catch (_error) {
      return '';
    }
  });
}

function normalizeDate(value, filePath) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  const text = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new Error(`Invalid date in ${filePath}: ${value}`);
  }
  const parsed = new Date(`${text}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw new Error(`Invalid date in ${filePath}: ${value}`);
  }
  return text;
}

function normalizeUpdatedAt(value, date, filePath) {
  if (!value) return `${date}T00:00:00.000Z`;
  const parsed = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid updatedAt in ${filePath}: ${value}`);
  }
  return parsed.toISOString();
}

function normalizeStringArray(value, fieldName, filePath) {
  if (value === undefined || value === null || value === '') return [];
  if (!Array.isArray(value)) {
    throw new Error(`Frontmatter "${fieldName}" must be an array in ${filePath}`);
  }
  const result = value.map((item) => String(item).trim()).filter(Boolean);
  if (new Set(result).size !== result.length) {
    throw new Error(`Frontmatter "${fieldName}" contains duplicates in ${filePath}`);
  }
  return result;
}

function normalizeCover(value, title, filePath) {
  if (!value) return null;
  if (typeof value === 'string') {
    return { src: value.trim(), alt: title };
  }
  if (typeof value === 'object' && typeof value.src === 'string') {
    return {
      src: value.src.trim(),
      alt: String(value.alt || title).trim(),
    };
  }
  throw new Error(`Frontmatter "cover" must be a URL/path or { src, alt } in ${filePath}`);
}

function resolveDefaultGroup(config) {
  const defaultGroup = String(config?.content?.defaultGroup || '').trim();
  if (!defaultGroup) {
    throw new Error('site.config.json content.defaultGroup must be a non-empty string');
  }
  return defaultGroup;
}

function loadArticles(contentDir, config) {
  const postsDir = path.join(contentDir, 'posts');
  if (!fs.existsSync(postsDir) || !fs.statSync(postsDir).isDirectory()) {
    throw new Error(`Content posts directory does not exist: ${postsDir}`);
  }

  const defaultGroup = resolveDefaultGroup(config);
  const files = fs.readdirSync(postsDir).filter((name) => name.endsWith('.md')).sort();
  if (files.length === 0) {
    throw new Error(`No Markdown articles found in ${postsDir}`);
  }

  const articles = files.map((name) => {
    const slug = name.slice(0, -3);
    const filePath = path.join(postsDir, name);
    if (!SLUG_PATTERN.test(slug)) {
      throw new Error(`Invalid article slug "${slug}" in ${filePath}`);
    }
    const parsed = matter(fs.readFileSync(filePath, 'utf8'));
    for (const field of REQUIRED_FIELDS) {
      if (parsed.data[field] === undefined || String(parsed.data[field]).trim() === '') {
        throw new Error(`Missing required frontmatter "${field}" in ${filePath}`);
      }
    }

    const title = String(parsed.data.title).trim();
    const excerpt = String(parsed.data.excerpt).trim();
    const group = String(parsed.data.group || '').trim() || defaultGroup;
    const date = normalizeDate(parsed.data.date, filePath);
    const aliases = normalizeStringArray(parsed.data.aliases, 'aliases', filePath);
    aliases.forEach((alias) => {
      if (!SLUG_PATTERN.test(alias)) {
        throw new Error(`Invalid alias "${alias}" in ${filePath}`);
      }
    });
    const notionId = String(parsed.data.notionId || parsed.data.id || `local:${slug}`).trim();
    if (!notionId) {
      throw new Error(`Missing stable notionId/id in ${filePath}`);
    }

    const body = parsed.content.trim();
    if (!body) {
      throw new Error(`Article body is empty in ${filePath}`);
    }

    return {
      notionId,
      slug,
      aliases,
      title,
      excerpt,
      group,
      tags: normalizeStringArray(parsed.data.tags, 'tags', filePath),
      date,
      updatedAt: normalizeUpdatedAt(parsed.data.updatedAt, date, filePath),
      cover: normalizeCover(parsed.data.cover, title, filePath),
      body,
      sourcePath: filePath,
      contentHash: `sha256:${sha256(body)}`,
    };
  });

  const ids = new Map();
  const routes = new Map();
  for (const article of articles) {
    if (ids.has(article.notionId)) {
      throw new Error(`Duplicate article id "${article.notionId}": ${ids.get(article.notionId)} and ${article.sourcePath}`);
    }
    ids.set(article.notionId, article.sourcePath);

    for (const route of [article.slug, ...article.aliases]) {
      if (routes.has(route)) {
        throw new Error(`Duplicate slug/alias "${route}": ${routes.get(route)} and ${article.sourcePath}`);
      }
      routes.set(route, article.sourcePath);
    }
  }

  return articles.sort((left, right) => {
    const byDate = right.date.localeCompare(left.date);
    return byDate || left.slug.localeCompare(right.slug);
  });
}

function defaultAboutArticle(config) {
  const title = `关于 ${config.site.title}`;
  const body = config.site.description || config.site.tagline || config.site.title;
  return {
    notionId: 'system:about',
    slug: config.content.aboutSlug,
    aliases: [],
    title,
    excerpt: config.site.description || body,
    group: resolveDefaultGroup(config),
    tags: [],
    date: '1970-01-01',
    updatedAt: '1970-01-01T00:00:00.000Z',
    cover: null,
    body,
    sourcePath: CONFIG_PATH,
    contentHash: `sha256:${sha256(body)}`,
  };
}

function safeContentUrl(rawValue, context) {
  const value = String(rawValue || '').trim();
  if (!value) return null;
  if (value.startsWith('#')) return value;

  const mediaMatch = value.match(/^(?:\.\.\/)?media\/([a-f0-9]{64}\.[a-z0-9]+)$/i);
  if (mediaMatch) {
    const mediaName = mediaMatch[1];
    const sourcePath = path.join(context.contentDir, 'media', mediaName);
    if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
      throw new Error(`Referenced media does not exist: ${sourcePath}`);
    }
    context.referencedMedia.add(mediaName);
    return `${context.rootPrefix}media/${mediaName}`;
  }

  if (/^https?:\/\//i.test(value)) return value;
  if (context.kind === 'link' && /^mailto:/i.test(value)) return value;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')) return null;
  if (value.includes('\\') || value.split('/').includes('..')) return null;
  return value;
}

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

function estimateReadingMinutes(markdownText) {
  const plain = String(markdownText || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ');
  const cjkCount = (plain.match(/[\u4e00-\u9fff]/g) || []).length;
  const wordCount = (plain.replace(/[\u4e00-\u9fff]/g, ' ').match(/[A-Za-z0-9_]+/g) || []).length;
  return Math.max(1, Math.round(cjkCount / 350 + wordCount / 200));
}

function resolveGroupLabel(groupKey, config) {
  const match = (config?.content?.groups || []).find((group) => group.key === groupKey);
  return match ? match.label : groupKey;
}

function renderMarkdown(article, contentDir, rootPrefix, referencedMedia, dimensionCache) {
  const renderer = new marked.Renderer();
  const headings = [];

  renderer.code = (code, infoString) => {
    const rawCode = typeof code === 'object' ? String(code.text || '') : String(code || '');
    const requestedLanguage = typeof infoString === 'object'
      ? String(infoString.lang || '')
      : String(infoString || '').trim().split(/\s+/)[0];
    const language = requestedLanguage && hljs.getLanguage(requestedLanguage)
      ? requestedLanguage
      : 'plaintext';
    const highlighted = hljs.highlight(rawCode, { language }).value;
    const langAttribute = language !== 'plaintext' ? ` data-lang="${escapeHtml(language)}"` : '';
    return `<div class="code-block"${langAttribute}><button class="copy-btn" type="button" data-default-label="复制" aria-label="复制代码">复制</button><pre><code class="hljs language-${escapeHtml(language)}">${highlighted}</code></pre></div>`;
  };

  renderer.heading = (text, level) => {
    const renderedText = typeof text === 'object' ? String(text.text || '') : String(text || '');
    const headingLevel = typeof text === 'object' ? Number(text.depth || level) : Number(level);
    if (headingLevel === 2 || headingLevel === 3) {
      const id = `sec-${headings.length + 1}`;
      const plainText = decodeHtmlEntities(renderedText.replace(/<[^>]+>/g, '')).trim();
      headings.push({ level: headingLevel, id, text: plainText });
      return `<h${headingLevel} id="${id}">${renderedText}</h${headingLevel}>\n`;
    }
    return `<h${headingLevel}>${renderedText}</h${headingLevel}>\n`;
  };

  renderer.table = (header, body) => {
    return `<div class="table-wrap"><table><thead>${header}</thead><tbody>${body}</tbody></table></div>\n`;
  };

  renderer.link = (href, title, text) => {
    const safeHref = safeContentUrl(href, {
      contentDir,
      rootPrefix,
      referencedMedia,
      kind: 'link',
    });
    if (!safeHref) return text;
    const titleAttribute = title ? ` title="${escapeHtml(title)}"` : '';
    const externalAttributes = /^https?:\/\//i.test(safeHref)
      ? ' target="_blank" rel="noopener noreferrer"'
      : '';
    return `<a href="${escapeHtml(safeHref)}"${titleAttribute}${externalAttributes}>${text}</a>`;
  };

  renderer.image = (href, title, text) => {
    const safeSrc = safeContentUrl(href, {
      contentDir,
      rootPrefix,
      referencedMedia,
      kind: 'image',
    });
    if (!safeSrc) return '';
    const titleAttribute = title ? ` title="${escapeHtml(title)}"` : '';
    const dims = resolveMediaDimensions(href, contentDir, dimensionCache);
    const sizeAttributes = dims ? ` width="${dims.width}" height="${dims.height}"` : '';
    return `<img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(text || '')}"${titleAttribute}${sizeAttributes} loading="lazy" decoding="async">`;
  };

  const rendered = marked.parse(article.body, {
    renderer,
    gfm: true,
    breaks: false,
    pedantic: false,
  });

  const html = sanitizeHtml(rendered, {
    allowedTags: [
      ...sanitizeHtml.defaults.allowedTags,
      'img', 'h1', 'h2', 'figure', 'figcaption', 'button', 'div', 'span',
    ],
    allowedAttributes: {
      a: ['href', 'name', 'target', 'rel', 'title'],
      img: ['src', 'alt', 'title', 'loading', 'decoding', 'width', 'height'],
      code: ['class'],
      div: ['class', 'data-lang'],
      span: ['class'],
      button: ['class', 'type', 'aria-label', 'data-default-label'],
      h1: ['id'],
      h2: ['id'],
      h3: ['id'],
      h4: ['id'],
      h5: ['id'],
      h6: ['id'],
      th: ['scope'],
      td: ['colspan', 'rowspan'],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowProtocolRelative: false,
    enforceHtmlBoundary: true,
  });

  return { html, headings };
}

function normalizeSiteUrl(value) {
  const text = String(value || '').trim().replace(/\/+$/, '');
  if (!text) return '';
  const parsed = new URL(text);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`SITE_URL must use http or https: ${value}`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

function absoluteUrl(siteUrl, route = '') {
  if (!siteUrl) return '';
  return `${siteUrl}/${String(route).replace(/^\/+/, '')}`;
}

function formatDisplayDate(date) {
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${date}T00:00:00.000Z`));
}

function buildHead({ config, title, description, canonical, rootPrefix, assetVersion, type = 'website', cover = null }) {
  const site = config.site;
  const canonicalMarkup = canonical ? `<link rel="canonical" href="${escapeHtml(canonical)}">` : '';
  const ogUrlMarkup = canonical ? `<meta property="og:url" content="${escapeHtml(canonical)}">` : '';
  const ogImageMarkup = cover && /^https?:\/\//i.test(cover)
    ? `<meta property="og:image" content="${escapeHtml(cover)}">`
    : '';
  return `<!DOCTYPE html>
<html lang="${escapeHtml(site.language)}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="description" content="${escapeHtml(description)}">
  <meta name="color-scheme" content="light dark">
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' https: data:; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'; upgrade-insecure-requests">
  <meta property="og:type" content="${escapeHtml(type)}">
  <meta property="og:site_name" content="${escapeHtml(site.title)}">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  ${ogUrlMarkup}
  ${ogImageMarkup}
  ${canonicalMarkup}
  <link rel="alternate" type="application/rss+xml" title="${escapeHtml(site.title)} RSS" href="${rootPrefix}feed.xml">
  <link rel="icon" type="image/svg+xml" href="${rootPrefix}favicon.svg?v=${FAVICON_VERSION}">
  <title>${escapeHtml(title)}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link id="font-stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@400;600;700&family=Fragment+Mono&display=swap" rel="stylesheet" media="print">
  <noscript><link href="https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@400;600;700&family=Fragment+Mono&display=swap" rel="stylesheet"></noscript>
  <link rel="stylesheet" href="${rootPrefix}style.css?v=${assetVersion}">
  <script src="${rootPrefix}theme.js?v=${assetVersion}"></script>
  <script defer src="${rootPrefix}runtime/app.js?v=${assetVersion}"></script>
</head>`;
}

function homeHeader(config, rootPrefix, groupNavHtml = '') {
  const bioText = config.site.tagline || config.site.description || '';
  return `<header class="site-header" id="top">
    <div class="site-header-top">
      <h1 class="site-brand"><a class="logo" href="${rootPrefix}index.html">${escapeHtml(config.site.title)}</a></h1>
      <nav class="site-nav" aria-label="主导航">
        <a href="${rootPrefix}index.html" aria-current="page">文章</a>
        <a href="${rootPrefix}about.html">关于</a>
        <a href="${rootPrefix}feed.xml">RSS</a>
      </nav>
    </div>
    <p class="bio">${escapeHtml(bioText)}</p>
    ${groupNavHtml}
  </header>
  <hr class="divider">`;
}

function subpageNav(config, rootPrefix) {
  return `<header class="subpage-nav" id="top">
    <a class="post-back" href="${rootPrefix}index.html">← 返回文章列表</a>
    <a class="subpage-brand" href="${rootPrefix}index.html">${escapeHtml(config.site.title)}</a>
  </header>`;
}

function footer(config, rootPrefix, currentPage = '') {
  const homeLink = currentPage === 'home'
    ? ''
    : `<a href="${rootPrefix}index.html">首页</a>`;
  const aboutAttributes = currentPage === 'about' ? ' aria-current="page"' : '';
  return `<footer class="footer">
    <div class="footer-label">联系与订阅</div>
    <div class="links-connect">
      ${homeLink}
      <a href="${rootPrefix}feed.xml">RSS 订阅</a>
      <!--email_off--><a href="mailto:${escapeHtml(config.site.email)}">邮箱</a><!--/email_off-->
      <a href="${rootPrefix}about.html"${aboutAttributes}>关于</a>
    </div>
  </footer>`;
}

function writeFile(outputDir, relativePath, content) {
  const targetPath = path.join(outputDir, relativePath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, content.endsWith('\n') ? content : `${content}\n`, 'utf8');
}

function copyFile(outputDir, relativePath) {
  const sourcePath = path.join(ROOT_DIR, relativePath);
  const targetPath = path.join(outputDir, relativePath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.copyFileSync(sourcePath, targetPath);
}

function buildIndex({ articles, config, siteUrl, outputDir, assetVersion }) {
  const posts = articles.filter((article) => article.slug !== config.content.aboutSlug);
  const configuredGroups = config.content.groups || [];
  const configuredKeys = new Set(configuredGroups.map((group) => group.key));
  const discoveredGroups = [...new Set(posts.map((article) => article.group))]
    .filter((group) => group && !configuredKeys.has(group))
    .sort((left, right) => left.localeCompare(right, config.site.language));
  const groups = [
    ...configuredGroups,
    ...discoveredGroups.map((group) => ({ key: group, label: group })),
  ];
  const activeGroups = groups
    .map((group) => ({
      ...group,
      items: posts.filter((article) => article.group === group.key),
    }))
    .filter((group) => group.items.length > 0);

  const groupNavHtml = activeGroups.length > 1
    ? `<nav class="group-nav" aria-label="文章分类">${activeGroups.map((group, index) => `<a href="#group-${index + 1}">${escapeHtml(group.label)} <span class="group-count">${group.items.length}</span></a>`).join('')}</nav>`
    : '';

  const sections = activeGroups.map((group, index) => {
    return `<section class="post-group" id="group-${index + 1}">
      <h2 class="group-title">${escapeHtml(group.label)}</h2>
      <ul class="group-list">
        ${group.items.map((article) => `<li class="entry">
          <a class="entry-link" href="posts/${escapeHtml(article.slug)}/">
            <h3 class="entry-title">${escapeHtml(article.title)}</h3>
            <div class="entry-meta-row">
              <time class="entry-meta" datetime="${article.date}">${escapeHtml(formatDisplayDate(article.date))}</time>
              ${article.tags.length ? `<span class="entry-tags">${article.tags.slice(0, 3).map((tag) => `#${escapeHtml(tag)}`).join(' ')}</span>` : ''}
            </div>
            ${article.excerpt ? `<p class="entry-excerpt">${escapeHtml(article.excerpt)}</p>` : ''}
          </a>
        </li>`).join('\n')}
      </ul>
    </section>`;
  }).join('\n');

  const content = sections || '<p class="empty-state">还没有发布文章。</p>';
  const head = buildHead({
    config,
    title: `${config.site.title} · ${config.site.tagline}`,
    description: config.site.description,
    canonical: absoluteUrl(siteUrl),
    rootPrefix: '',
    assetVersion,
  });
  writeFile(outputDir, 'index.html', `${head}
<body data-page="home">
  <a class="skip-link" href="#main-content">跳到正文</a>
  <div class="page">
    ${homeHeader(config, '', groupNavHtml)}
    <main id="main-content">
      <div class="entries grouped-entries" aria-label="文章列表">${content}</div>
    </main>
    ${footer(config, '', 'home')}
  </div>
</body>
</html>`);
}

function resolveCover(article, contentDir, rootPrefix, referencedMedia, dimensionCache) {
  if (!article.cover) return null;
  const src = safeContentUrl(article.cover.src, {
    contentDir,
    rootPrefix,
    referencedMedia,
    kind: 'image',
  });
  if (!src) return null;
  const dims = resolveMediaDimensions(article.cover.src, contentDir, dimensionCache);
  return { src, alt: article.cover.alt, width: dims?.width || null, height: dims?.height || null };
}

function renderCoverImage(cover) {
  if (!cover) return '';
  const sizeAttributes = cover.width && cover.height
    ? ` width="${cover.width}" height="${cover.height}"`
    : '';
  return `<img class="post-cover" src="${escapeHtml(cover.src)}" alt="${escapeHtml(cover.alt)}"${sizeAttributes} loading="eager" fetchpriority="high" decoding="async">`;
}

function renderPostToc(headings) {
  if (!headings || headings.length < 3) return '';
  return `<details class="post-toc">
    <summary class="post-toc-title">目录（${headings.length} 节）</summary>
    <ol class="post-toc-list">
      ${headings.map((heading) => `<li class="post-toc-item post-toc-level-${heading.level}"><a href="#${escapeHtml(heading.id)}">${escapeHtml(heading.text)}</a></li>`).join('\n      ')}
    </ol>
  </details>`;
}

function renderPostPager(prevArticle, nextArticle, rootPrefix) {
  const neighborLinks = (prevArticle || nextArticle)
    ? `<div class="post-pager-neighbors">
        ${prevArticle
          ? `<a class="post-pager-card post-pager-prev" href="../${escapeHtml(prevArticle.slug)}/"><span class="post-pager-dir">← 较新一篇</span><span class="post-pager-name">${escapeHtml(prevArticle.title)}</span></a>`
          : '<span></span>'}
        ${nextArticle
          ? `<a class="post-pager-card post-pager-next" href="../${escapeHtml(nextArticle.slug)}/"><span class="post-pager-dir">较早一篇 →</span><span class="post-pager-name">${escapeHtml(nextArticle.title)}</span></a>`
          : '<span></span>'}
      </div>`
    : '';
  return `<nav class="post-pager" aria-label="文章导航">
    ${neighborLinks}
    <div class="post-pager-actions">
      <a href="${rootPrefix}index.html">← 返回文章列表</a>
      <a href="#top">↑ 回到顶部</a>
    </div>
  </nav>`;
}

function buildArticlePage({ article, prevArticle = null, nextArticle = null, config, contentDir, siteUrl, outputDir, assetVersion, referencedMedia, dimensionCache }) {
  const rootPrefix = '../../';
  const cover = resolveCover(article, contentDir, rootPrefix, referencedMedia, dimensionCache);
  const { html: rendered, headings } = renderMarkdown(article, contentDir, rootPrefix, referencedMedia, dimensionCache);
  const readingMinutes = estimateReadingMinutes(article.body);
  const groupLabel = resolveGroupLabel(article.group, config);
  const tagsMarkup = article.tags.length
    ? `<span class="post-tags">${article.tags.slice(0, 4).map((tag) => `#${escapeHtml(tag)}`).join(' ')}</span>`
    : '';
  const canonical = absoluteUrl(siteUrl, `posts/${article.slug}/`);
  const absoluteCover = cover && /^https?:\/\//i.test(cover.src)
    ? cover.src
    : cover && siteUrl
      ? absoluteUrl(siteUrl, cover.src.replace(/^\.\.\/\.\.\//, ''))
      : null;
  const head = buildHead({
    config,
    title: `${article.title} · ${config.site.title}`,
    description: article.excerpt,
    canonical,
    rootPrefix,
    assetVersion,
    type: 'article',
    cover: absoluteCover,
  });
  writeFile(outputDir, `posts/${article.slug}/index.html`, `${head}
<body data-page="post">
  <a class="skip-link" href="#main-content">跳到正文</a>
  <div class="reading-progress" aria-hidden="true"></div>
  <div class="page">
    ${subpageNav(config, rootPrefix)}
    <main id="main-content">
      <article>
        <div class="post-shell">
          <h1 class="post-title">${escapeHtml(article.title)}</h1>
          <div class="post-meta-bar">
            <time class="post-meta" datetime="${article.date}">${escapeHtml(formatDisplayDate(article.date))}</time>
            <span class="post-group-badge">${escapeHtml(groupLabel)}</span>
            <span class="post-reading-time">约 ${readingMinutes} 分钟阅读</span>
            ${tagsMarkup}
          </div>
          ${renderCoverImage(cover)}
          ${renderPostToc(headings)}
          <div class="post-content">${rendered}</div>
          ${renderPostPager(prevArticle, nextArticle, rootPrefix)}
        </div>
      </article>
    </main>
    ${footer(config, rootPrefix, 'post')}
  </div>
</body>
</html>`);
}

function buildAboutPage({ article, config, contentDir, siteUrl, outputDir, assetVersion, referencedMedia, dimensionCache }) {
  const { html: rendered } = renderMarkdown(article, contentDir, '', referencedMedia, dimensionCache);
  const cover = resolveCover(article, contentDir, '', referencedMedia, dimensionCache);
  const head = buildHead({
    config,
    title: `${article.title} · ${config.site.title}`,
    description: article.excerpt,
    canonical: absoluteUrl(siteUrl, 'about.html'),
    rootPrefix: '',
    assetVersion,
    cover: cover?.src,
  });
  writeFile(outputDir, 'about.html', `${head}
<body data-page="about">
  <a class="skip-link" href="#main-content">跳到正文</a>
  <div class="page">
    ${subpageNav(config, '')}
    <main id="main-content">
      <article>
        <div class="post-shell about-content">
          <h1 class="post-title">${escapeHtml(article.title)}</h1>
          ${renderCoverImage(cover)}
          <div class="post-content">${rendered}</div>
        </div>
      </article>
    </main>
    ${footer(config, '', 'about')}
  </div>
</body>
</html>`);
}

function buildAliasPage({ alias, article, config, siteUrl, outputDir, assetVersion }) {
  const rootPrefix = '../../';
  const target = `../${article.slug}/`;
  const canonical = absoluteUrl(siteUrl, `posts/${article.slug}/`);
  const head = buildHead({
    config,
    title: `${article.title} · ${config.site.title}`,
    description: `此文章已迁移到 ${article.title}`,
    canonical,
    rootPrefix,
    assetVersion,
  }).replace('</head>', `  <meta http-equiv="refresh" content="0; url=${escapeHtml(target)}">\n</head>`);
  writeFile(outputDir, `posts/${alias}/index.html`, `${head}
<body data-page="redirect">
  <div class="page"><main id="main-content"><div class="post-shell">
    <h1 class="post-title">文章地址已更新</h1>
    <div class="post-content"><p><a href="${escapeHtml(target)}">前往《${escapeHtml(article.title)}》</a></p></div>
  </div></main></div>
</body>
</html>`);
}

function buildLegacyPage({ config, outputDir, assetVersion }) {
  const head = buildHead({
    config,
    title: `文章跳转 · ${config.site.title}`,
    description: '正在跳转到文章的新地址。',
    canonical: '',
    rootPrefix: '',
    assetVersion,
  }).replace('</head>', `  <script defer src="runtime/legacy.js?v=${assetVersion}"></script>\n</head>`);
  writeFile(outputDir, 'post.html', `${head}
<body data-page="legacy">
  <a class="skip-link" href="#main-content">跳到正文</a>
  <div class="page"><main id="main-content"><div class="post-shell">
    <h1 class="post-title" id="legacy-title">正在查找文章…</h1>
    <div class="post-content" id="legacy-message"><p>旧链接仍然有效，页面会自动跳转。</p><noscript><p>请启用 JavaScript，或从<a href="index.html">首页</a>打开文章。</p></noscript></div>
  </div></main></div>
</body>
</html>`);
}

function buildNotFoundPage({ config, siteUrl, outputDir, assetVersion }) {
  const head = buildHead({
    config,
    title: `页面不存在 · ${config.site.title}`,
    description: '页面不存在，或者链接已经失效。',
    canonical: absoluteUrl(siteUrl, '404.html'),
    rootPrefix: '',
    assetVersion,
  });
  writeFile(outputDir, '404.html', `${head}
<body data-page="not-found">
  <a class="skip-link" href="#main-content">跳到正文</a>
  <div class="page">${subpageNav(config, '')}<main id="main-content"><div class="post-shell">
    <h1 class="post-title">页面不存在</h1>
    <div class="post-content"><p>这篇文章不存在，或者链接已经失效。</p><p><a href="index.html">返回首页</a></p></div>
  </div></main>${footer(config, '', 'not-found')}</div>
</body>
</html>`);
}

function buildFeeds({ articles, config, siteUrl, outputDir }) {
  const posts = articles.filter((article) => article.slug !== config.content.aboutSlug);
  const homeUrl = absoluteUrl(siteUrl) || './';
  const latest = posts.slice(0, 20);
  const rss = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    '  <channel>',
    `    <title>${escapeXml(config.site.title)}</title>`,
    `    <link>${escapeXml(homeUrl)}</link>`,
    `    <description>${escapeXml(config.site.description)}</description>`,
    `    <language>${escapeXml(config.site.language)}</language>`,
    `    <lastBuildDate>${new Date(`${latest[0]?.date || '1970-01-01'}T00:00:00.000Z`).toUTCString()}</lastBuildDate>`,
    ...latest.flatMap((article) => {
      const link = absoluteUrl(siteUrl, `posts/${article.slug}/`) || `posts/${article.slug}/`;
      return [
        '    <item>',
        `      <title>${escapeXml(article.title)}</title>`,
        `      <link>${escapeXml(link)}</link>`,
        `      <guid>${escapeXml(link)}</guid>`,
        `      <pubDate>${new Date(`${article.date}T00:00:00.000Z`).toUTCString()}</pubDate>`,
        `      <description>${escapeXml(article.excerpt)}</description>`,
        '    </item>',
      ];
    }),
    '  </channel>',
    '</rss>',
  ].join('\n');
  writeFile(outputDir, 'feed.xml', rss);

  const sitemapRoutes = ['', 'about.html', ...posts.map((article) => `posts/${article.slug}/`)];
  const sitemap = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...sitemapRoutes.map((route) => `  <url><loc>${escapeXml(absoluteUrl(siteUrl, route) || route || './')}</loc></url>`),
    '</urlset>',
  ].join('\n');
  writeFile(outputDir, 'sitemap.xml', sitemap);

  const robots = [
    'User-agent: *',
    'Allow: /',
    '',
    `Sitemap: ${absoluteUrl(siteUrl, 'sitemap.xml') || 'sitemap.xml'}`,
  ].join('\n');
  writeFile(outputDir, 'robots.txt', robots);
}

function copyMedia(contentDir, outputDir) {
  const mediaDir = path.join(contentDir, 'media');
  if (!fs.existsSync(mediaDir)) return [];
  const names = fs.readdirSync(mediaDir).sort();
  const copied = [];
  for (const name of names) {
    const source = path.join(mediaDir, name);
    if (!fs.statSync(source).isFile()) {
      throw new Error(`Nested media directories are not supported: ${source}`);
    }
    if (!/^[a-f0-9]{64}\.[a-z0-9]+$/i.test(name)) {
      throw new Error(`Media filename is not content-addressed: ${source}`);
    }
    const bytes = fs.readFileSync(source);
    if (sha256(bytes) !== name.split('.')[0].toLowerCase()) {
      throw new Error(`Media checksum does not match filename: ${source}`);
    }
    const target = path.join(outputDir, 'media', name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    copied.push(name);
  }
  return copied;
}

function replaceOutputAtomically(stagingDir, outputDir) {
  const backupDir = `${outputDir}.previous-${process.pid}`;
  let movedExisting = false;
  try {
    if (fs.existsSync(outputDir)) {
      fs.renameSync(outputDir, backupDir);
      movedExisting = true;
    }
    fs.renameSync(stagingDir, outputDir);
    if (movedExisting) fs.rmSync(backupDir, { recursive: true, force: true });
  } catch (error) {
    if (!fs.existsSync(outputDir) && movedExisting && fs.existsSync(backupDir)) {
      fs.renameSync(backupDir, outputDir);
    }
    throw error;
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = readJson(CONFIG_PATH);
  const contentDir = resolveFromRoot(args.content || process.env.CONTENT_DIR || 'content/fixtures');
  const outputDir = resolveFromRoot(args.output || process.env.DIST_DIR || 'dist');
  if (outputDir === ROOT_DIR || outputDir === path.parse(outputDir).root) {
    throw new Error(`Refusing unsafe output directory: ${outputDir}`);
  }
  const siteUrl = normalizeSiteUrl(args['site-url'] || process.env.SITE_URL || config.site.publicUrl);
  const identityPath = args.identity || process.env.PUBLISH_IDENTITY_FILE;
  let publicationIdentity = null;
  if (identityPath) {
    publicationIdentity = validatePublicationIdentity(readJson(resolveFromRoot(identityPath)), { siteUrl });
    const checkedOutCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT_DIR, encoding: 'utf8' }).trim();
    if (publicationIdentity.sourceCommit !== checkedOutCommit) throw new Error('Publication sourceCommit is not the checked-out HEAD');
    if (publicationIdentity.contentFingerprint !== computeContentFingerprint(contentDir)) throw new Error('Publication content fingerprint is stale');
    const generator = computeGeneratorFingerprint();
    if (publicationIdentity.generatorFingerprint !== generator.generatorFingerprint) throw new Error('Publication generator fingerprint is stale');
    if (JSON.stringify(publicationIdentity.buildEnvironment) !== JSON.stringify(generator.buildEnvironment)) throw new Error('Publication build environment is stale');
  } else if (process.env.BLOG_PRODUCTION === '1') {
    throw new Error('Production build requires --identity or PUBLISH_IDENTITY_FILE');
  }
  const articles = loadArticles(contentDir, config);
  const about = articles.find((article) => article.slug === config.content.aboutSlug)
    || defaultAboutArticle(config);
  const assetFiles = [
    'style.css', 'theme.js', 'chrome/background.js', 'chrome/nav.js', 'chrome/init.js',
    'runtime/page.js', 'runtime/legacy.js',
  ];
  const assetVersion = sha256(assetFiles.map((file) => fs.readFileSync(path.join(ROOT_DIR, file))).join('\n')).slice(0, 12);
  const stagingDir = fs.mkdtempSync(path.join(path.dirname(outputDir), `.${path.basename(outputDir)}-build-`));
  const referencedMedia = new Set();
  const dimensionCache = new Map();

  try {
    const readAsset = (file) => fs.readFileSync(path.join(ROOT_DIR, file), 'utf8');
    writeFile(stagingDir, 'style.css', minifyCss(readAsset('style.css')));
    writeFile(stagingDir, 'theme.js', minifyJs(readAsset('theme.js'), 'theme.js'));
    const appBundleSource = [
      'chrome/background.js',
      'chrome/nav.js',
      'chrome/init.js',
      'runtime/page.js',
    ].map(readAsset).join('\n');
    writeFile(stagingDir, 'runtime/app.js', minifyJs(appBundleSource, 'runtime/app.js'));
    writeFile(stagingDir, 'runtime/legacy.js', minifyJs(readAsset('runtime/legacy.js'), 'runtime/legacy.js'));
    writeFile(stagingDir, 'favicon.svg', FAVICON_SVG);

    const copiedMedia = copyMedia(contentDir, stagingDir);
    buildIndex({ articles, config, siteUrl, outputDir: stagingDir, assetVersion });
    buildAboutPage({ article: about, config, contentDir, siteUrl, outputDir: stagingDir, assetVersion, referencedMedia, dimensionCache });

    const posts = articles.filter((article) => article.slug !== config.content.aboutSlug);
    posts.forEach((article, index) => {
      buildArticlePage({
        article,
        prevArticle: posts[index - 1] || null,
        nextArticle: posts[index + 1] || null,
        config,
        contentDir,
        siteUrl,
        outputDir: stagingDir,
        assetVersion,
        referencedMedia,
        dimensionCache,
      });
      article.aliases.forEach((alias) => buildAliasPage({ alias, article, config, siteUrl, outputDir: stagingDir, assetVersion }));
    });

    buildLegacyPage({ config, outputDir: stagingDir, assetVersion });
    buildNotFoundPage({ config, siteUrl, outputDir: stagingDir, assetVersion });
    buildFeeds({ articles, config, siteUrl, outputDir: stagingDir });

    const routes = {};
    const aliases = {};
    posts.forEach((article) => {
      routes[article.slug] = `posts/${article.slug}/`;
      article.aliases.forEach((alias) => {
        routes[alias] = `posts/${article.slug}/`;
        aliases[alias] = article.slug;
      });
    });
    writeFile(stagingDir, 'redirects.json', JSON.stringify({ schemaVersion: 1, routes, aliases }, null, 2));

    const postsJson = posts.map((article) => ({
      schemaVersion: 1,
      id: article.notionId,
      notionId: article.notionId,
      slug: article.slug,
      aliases: article.aliases,
      title: article.title,
      date: article.date,
      updatedAt: article.updatedAt,
      excerpt: article.excerpt,
      group: article.group,
      tags: article.tags,
      cover: article.cover,
      path: `posts/${article.slug}/`,
      contentHash: article.contentHash,
    }));
    writeFile(stagingDir, 'posts.json', JSON.stringify(postsJson, null, 2));

    const sourceManifestPath = path.join(contentDir, 'manifest.json');
    const sourceManifest = fs.existsSync(sourceManifestPath) ? readJson(sourceManifestPath) : null;
    const deterministicBuildTime = sourceManifest?.generatedAt
      || process.env.BUILD_TIMESTAMP
      || articles.map((article) => article.updatedAt).sort().at(-1)
      || '1970-01-01T00:00:00.000Z';
    const buildHash = `sha256:${sha256(JSON.stringify({
      config,
      assetVersion,
      articles: articles.map(({ notionId, slug, aliases: articleAliases, updatedAt, contentHash }) => ({
        notionId, slug, aliases: articleAliases, updatedAt, contentHash,
      })),
      sourceManifestHash: sourceManifest ? sha256(JSON.stringify(sourceManifest)) : null,
    }))}`;
    const manifest = {
      schemaVersion: 1,
      source: sourceManifest ? 'notion' : 'fixtures',
      sourceManifestHash: sourceManifest ? `sha256:${sha256(JSON.stringify(sourceManifest))}` : null,
      builtAt: deterministicBuildTime,
      siteUrl,
      buildHash,
      ...(publicationIdentity || {}),
      articleCount: posts.length,
      mediaCount: copiedMedia.length,
      referencedMedia: [...referencedMedia].sort(),
      articles: postsJson.map((article) => ({
        id: article.id,
        slug: article.slug,
        aliases: article.aliases,
        updatedAt: article.updatedAt,
        route: article.path,
        contentHash: article.contentHash,
      })),
    };
    writeFile(stagingDir, 'content-manifest.json', JSON.stringify(manifest, null, 2));
    writeFile(stagingDir, '.nojekyll', '');

    replaceOutputAtomically(stagingDir, outputDir);
    console.log(`Static site built: ${outputDir}`);
    console.log(`Content source: ${contentDir}`);
    console.log(`Articles: ${posts.length}; media: ${copiedMedia.length}; build: ${buildHash}`);
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

try {
  main();
} catch (error) {
  console.error(`[build] ${error.message}`);
  process.exitCode = 1;
}
