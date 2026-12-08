'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const matter = require('gray-matter');
const {
  ROOT_DIR,
  CONFIG_PATH,
  readJson,
  loadSiteConfig,
  sha256,
  normalizeSiteUrl,
} = require('./lib/utils');
const { FAVICON_SVG, minifyCss, minifyJs } = require('./lib/assets');
const {
  writeFile,
  buildIndex,
  buildArticlePage,
  buildAboutPage,
  buildAliasPage,
  buildLegacyPage,
  buildNotFoundPage,
  buildFeeds,
} = require('./lib/templates');
const {
  computeContentFingerprint,
  computeGeneratorFingerprint,
  validatePublicationIdentity,
} = require('./publish-fingerprint');

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REQUIRED_FIELDS = ['title', 'date', 'excerpt'];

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

function parseArticleFile(filePath, slug, config) {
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
  const notionId = String(parsed.data.notionId || parsed.data.id || `local:${slug}`).trim();
  if (!notionId) {
    throw new Error(`Missing stable notionId/id in ${filePath}`);
  }

  const defaultGroup = resolveDefaultGroup(config);
  const groupOverrides = config?.content?.groupOverrides || {};
  const overrideGroup = String(groupOverrides[notionId] || groupOverrides[slug] || '').trim();
  const group = overrideGroup || String(parsed.data.group || '').trim() || defaultGroup;

  const date = normalizeDate(parsed.data.date, filePath);
  const aliases = normalizeStringArray(parsed.data.aliases, 'aliases', filePath);
  aliases.forEach((alias) => {
    if (!SLUG_PATTERN.test(alias)) {
      throw new Error(`Invalid alias "${alias}" in ${filePath}`);
    }
  });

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
}

function loadArticles(contentDir, config) {
  const postsDir = path.join(contentDir, 'posts');
  if (!fs.existsSync(postsDir) || !fs.statSync(postsDir).isDirectory()) {
    throw new Error(`Content posts directory does not exist: ${postsDir}`);
  }

  const files = fs.readdirSync(postsDir).filter((name) => name.endsWith('.md')).sort();
  if (files.length === 0) {
    throw new Error(`No Markdown articles found in ${postsDir}`);
  }

  const articles = files.map((name) => parseArticleFile(path.join(postsDir, name), name.slice(0, -3), config));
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

function loadLocalAboutArticle(config) {
  const aboutPath = path.join(ROOT_DIR, 'content', 'about.md');
  if (!fs.existsSync(aboutPath) || !fs.statSync(aboutPath).isFile()) {
    return null;
  }
  return parseArticleFile(aboutPath, config.content.aboutSlug, config);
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
  const config = loadSiteConfig();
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
    if (publicationIdentity.sourceCommit !== checkedOutCommit) {
      throw new Error('Publication sourceCommit is not the checked-out HEAD');
    }
    if (publicationIdentity.contentFingerprint !== computeContentFingerprint(contentDir)) {
      throw new Error('Publication content fingerprint is stale');
    }
    const generator = computeGeneratorFingerprint();
    if (publicationIdentity.generatorFingerprint !== generator.generatorFingerprint) {
      throw new Error('Publication generator fingerprint is stale');
    }
    if (JSON.stringify(publicationIdentity.buildEnvironment) !== JSON.stringify(generator.buildEnvironment)) {
      throw new Error('Publication build environment is stale');
    }
  } else if (process.env.BLOG_PRODUCTION === '1') {
    throw new Error('Production build requires --identity or PUBLISH_IDENTITY_FILE');
  }

  const articles = loadArticles(contentDir, config);
  const about = articles.find((article) => article.slug === config.content.aboutSlug)
    || loadLocalAboutArticle(config)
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
      aboutContentHash: about.contentHash,
      generatorFingerprint: publicationIdentity?.generatorFingerprint || null,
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
