const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const ROOT_DIR = path.resolve(__dirname, '..');
const BUILD_SCRIPT = path.join(ROOT_DIR, 'scripts', 'build-site.js');
const VALIDATE_SCRIPT = path.join(ROOT_DIR, 'scripts', 'validate-dist.js');

test('build sanitizes article HTML and keeps the publishing boundary clean', (t) => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mozhu-build-test-'));
  t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));
  const contentDir = path.join(temporaryRoot, 'content');
  const outputDir = path.join(temporaryRoot, 'dist');
  fs.cpSync(path.join(ROOT_DIR, 'content', 'fixtures'), contentDir, { recursive: true });
  fs.writeFileSync(path.join(contentDir, 'posts', 'unsafe-html.md'), `---
notionId: fixture-unsafe-html
title: Unsafe HTML test
date: 2026-04-27
updatedAt: 2026-04-27T00:00:00.000Z
excerpt: Security regression fixture
group: tech
tags: []
cover: ""
aliases: []
---

<script>alert('xss')</script>

[unsafe](javascript:alert(1))

![unsafe](data:image/svg+xml,<svg onload=alert(1)>)
`, 'utf8');

  const build = spawnSync(process.execPath, [BUILD_SCRIPT, '--content', contentDir, '--output', outputDir], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
  });
  assert.equal(build.status, 0, build.stderr || build.stdout);
  const article = fs.readFileSync(path.join(outputDir, 'posts', 'unsafe-html', 'index.html'), 'utf8');
  const content = article.match(/<div class="post-content">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.doesNotMatch(content, /<script/i);
  assert.doesNotMatch(content, /javascript:/i);
  assert.doesNotMatch(content, /onload=/i);
  assert.doesNotMatch(article, /node_modules|package-lock\.json|\.env/);
});

test('SITE_URL is consistent across discovery metadata and output validation', (t) => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mozhu-site-url-test-'));
  t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));
  const contentDir = path.join(ROOT_DIR, 'content', 'fixtures');
  const outputDir = path.join(temporaryRoot, 'dist');
  const siteUrl = 'https://canonical.example.test/blog';

  const build = spawnSync(process.execPath, [
    BUILD_SCRIPT,
    '--content', contentDir,
    '--output', outputDir,
    '--site-url', siteUrl,
  ], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
  });
  assert.equal(build.status, 0, build.stderr || build.stdout);

  const home = fs.readFileSync(path.join(outputDir, 'index.html'), 'utf8');
  const article = fs.readFileSync(path.join(outputDir, 'posts', 'hello-world', 'index.html'), 'utf8');
  const feed = fs.readFileSync(path.join(outputDir, 'feed.xml'), 'utf8');
  const sitemap = fs.readFileSync(path.join(outputDir, 'sitemap.xml'), 'utf8');
  const robots = fs.readFileSync(path.join(outputDir, 'robots.txt'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(outputDir, 'content-manifest.json'), 'utf8'));

  assert.match(home, /<link rel="canonical" href="https:\/\/canonical\.example\.test\/blog\/">/);
  assert.match(home, /<meta property="og:url" content="https:\/\/canonical\.example\.test\/blog\/">/);
  assert.match(article, /<link rel="canonical" href="https:\/\/canonical\.example\.test\/blog\/posts\/hello-world\/">/);
  assert.match(article, /<meta property="og:url" content="https:\/\/canonical\.example\.test\/blog\/posts\/hello-world\/">/);
  assert.match(article, /<!--email_off--><a href="mailto:wsf430mike@gmail\.com">邮箱<\/a><!--\/email_off-->/);
  assert.match(feed, /<link>https:\/\/canonical\.example\.test\/blog\/<\/link>/);
  assert.match(feed, /<guid>https:\/\/canonical\.example\.test\/blog\/posts\/hello-world\/<\/guid>/);
  assert.match(sitemap, /<loc>https:\/\/canonical\.example\.test\/blog\/posts\/hello-world\/<\/loc>/);
  assert.match(robots, /Sitemap: https:\/\/canonical\.example\.test\/blog\/sitemap\.xml/);
  assert.equal(manifest.siteUrl, siteUrl);

  const validation = spawnSync(process.execPath, [VALIDATE_SCRIPT, '--output', outputDir], {
    cwd: ROOT_DIR,
    env: { ...process.env, SITE_URL: siteUrl },
    encoding: 'utf8',
  });
  assert.equal(validation.status, 0, validation.stderr || validation.stdout);

  const mismatch = spawnSync(process.execPath, [VALIDATE_SCRIPT, '--output', outputDir], {
    cwd: ROOT_DIR,
    env: { ...process.env, SITE_URL: 'https://wrong.example.test' },
    encoding: 'utf8',
  });
  assert.equal(mismatch.status, 1);
  assert.match(`${mismatch.stdout}\n${mismatch.stderr}`, /does not (?:use|match) SITE_URL/);
});

test('build preserves legacy groups and reads a missing group from site.config', (t) => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mozhu-groups-test-'));
  t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));
  const contentDir = path.join(temporaryRoot, 'content');
  const outputDir = path.join(temporaryRoot, 'dist');
  fs.cpSync(path.join(ROOT_DIR, 'content', 'fixtures'), contentDir, { recursive: true });
  fs.writeFileSync(path.join(contentDir, 'posts', 'research-note.md'), `---
notionId: fixture-research-note
title: Research note
date: 2026-04-28
updatedAt: 2026-04-28T00:00:00.000Z
excerpt: Dynamic group regression fixture
group: 研究札记
tags: []
cover: ""
aliases: []
---

Research body.
`, 'utf8');
  fs.writeFileSync(path.join(contentDir, 'posts', 'default-note.md'), `---
notionId: fixture-default-note
title: Default note
date: 2026-04-27
updatedAt: 2026-04-27T00:00:00.000Z
excerpt: Default group regression fixture
tags: []
cover: ""
aliases: []
---

Default body.
`, 'utf8');

  const build = spawnSync(process.execPath, [BUILD_SCRIPT, '--content', contentDir, '--output', outputDir], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
  });
  assert.equal(build.status, 0, build.stderr || build.stdout);
  const home = fs.readFileSync(path.join(outputDir, 'index.html'), 'utf8');
  const posts = JSON.parse(fs.readFileSync(path.join(outputDir, 'posts.json'), 'utf8'));
  const config = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'site.config.json'), 'utf8'));
  assert.match(home, /<h2 class="group-title">研究札记<\/h2>/);
  assert.match(home, /href="posts\/research-note\/"/);
  assert.match(home, /href="posts\/default-note\/"/);
  assert.equal(posts.find((post) => post.slug === 'research-note').group, '研究札记');
  assert.equal(posts.find((post) => post.slug === 'default-note').group, config.content.defaultGroup);
});

test('build does not require a specially configured Notion about article', (t) => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mozhu-about-test-'));
  t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));
  const contentDir = path.join(temporaryRoot, 'content');
  const outputDir = path.join(temporaryRoot, 'dist');
  fs.cpSync(path.join(ROOT_DIR, 'content', 'fixtures'), contentDir, { recursive: true });
  fs.rmSync(path.join(contentDir, 'posts', 'about.md'));

  const build = spawnSync(process.execPath, [BUILD_SCRIPT, '--content', contentDir, '--output', outputDir], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
  });
  assert.equal(build.status, 0, build.stderr || build.stdout);
  const about = fs.readFileSync(path.join(outputDir, 'about.html'), 'utf8');
  assert.match(about, /<h1 class="post-title">关于 Minliny<\/h1>/);
  assert.match(about, /做有意思的事情/);
});

test('build bundles and minifies assets, boots theme synchronously, and eliminates heavy SVG filters', (t) => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mozhu-perf-test-'));
  t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));
  const outputDir = path.join(temporaryRoot, 'dist');

  const build = spawnSync(process.execPath, [
    BUILD_SCRIPT,
    '--content', path.join(ROOT_DIR, 'content', 'fixtures'),
    '--output', outputDir,
  ], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
  });
  assert.equal(build.status, 0, build.stderr || build.stdout);

  const home = fs.readFileSync(path.join(outputDir, 'index.html'), 'utf8');
  const legacy = fs.readFileSync(path.join(outputDir, 'post.html'), 'utf8');
  const config = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'site.config.json'), 'utf8'));

  assert.match(home, new RegExp(`<p class="bio">${config.site.tagline}</p>`));
  assert.match(home, /<link id="font-stylesheet" href="[^"]+" rel="stylesheet" media="print">/);
  assert.doesNotMatch(home, /Noto\+Sans\+SC/);
  assert.match(home, /<script src="theme\.js\?v=[a-f0-9]+"><\/script>/);
  assert.match(home, /<script defer src="runtime\/app\.js\?v=[a-f0-9]+"><\/script>/);
  assert.doesNotMatch(home, /chrome\/background\.js/);
  assert.match(legacy, /<script defer src="runtime\/legacy\.js\?v=[a-f0-9]+"><\/script>/);

  const cssOut = fs.readFileSync(path.join(outputDir, 'style.css'), 'utf8');
  const cssSource = fs.readFileSync(path.join(ROOT_DIR, 'style.css'), 'utf8');
  assert.ok(cssOut.length < cssSource.length, 'minified style.css should be smaller than source');
  assert.doesNotMatch(cssOut, /feTurbulence/);
  assert.doesNotMatch(cssOut, /invert\(1\)\s*hue-rotate/);
  assert.doesNotMatch(cssOut, /data:image\/png;base64,/);

  for (const rel of ['theme.js', 'runtime/app.js', 'runtime/legacy.js']) {
    const code = fs.readFileSync(path.join(outputDir, rel), 'utf8');
    new vm.Script(code, { filename: rel });
  }
  const appOut = fs.readFileSync(path.join(outputDir, 'runtime/app.js'), 'utf8');
  assert.doesNotMatch(appOut, /<animateTransform/);
  assert.doesNotMatch(appOut, /bf-near/);
});

test('build embeds intrinsic dimensions for local media images and fetchpriority for covers', (t) => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mozhu-media-dims-'));
  t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));
  const contentDir = path.join(temporaryRoot, 'content');
  const outputDir = path.join(temporaryRoot, 'dist');
  fs.cpSync(path.join(ROOT_DIR, 'content', 'fixtures'), contentDir, { recursive: true });

  // Minimal valid 320x180 PNG header + IHDR + IEND (hashed for content-addressed media)
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(320, 0);
  ihdrData.writeUInt32BE(180, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const pngBuffer = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0x00, 0x00, 0x00, 0x0d]),
    Buffer.from('IHDR', 'ascii'),
    ihdrData,
    Buffer.alloc(4),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
    Buffer.from('IEND', 'ascii'),
    Buffer.alloc(4),
  ]);
  const hash = crypto.createHash('sha256').update(pngBuffer).digest('hex');
  const mediaName = `${hash}.png`;
  fs.mkdirSync(path.join(contentDir, 'media'), { recursive: true });
  fs.writeFileSync(path.join(contentDir, 'media', mediaName), pngBuffer);
  fs.writeFileSync(path.join(contentDir, 'posts', 'media-post.md'), `---
notionId: fixture-media-post
title: Media dimensions test
date: 2026-05-01
updatedAt: 2026-05-01T00:00:00.000Z
excerpt: Image dimensions fixture
group: tech
tags: []
cover: ../media/${mediaName}
aliases: []
---

![Inline picture](../media/${mediaName})
`, 'utf8');

  const build = spawnSync(process.execPath, [BUILD_SCRIPT, '--content', contentDir, '--output', outputDir], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
  });
  assert.equal(build.status, 0, build.stderr || build.stdout);
  const article = fs.readFileSync(path.join(outputDir, 'posts', 'media-post', 'index.html'), 'utf8');
  assert.match(article, /<img class="post-cover"[^>]*width="320" height="180"[^>]*fetchpriority="high"/);
  assert.match(article, /<div class="post-content"><p><img[^>]*width="320" height="180" loading="lazy" decoding="async"\s*\/?><\/p>/);
});

test('build generates accessible navigation, TOC, table wrapper, pager, and two-switch theme UI', (t) => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mozhu-ux-test-'));
  t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));
  const contentDir = path.join(temporaryRoot, 'content');
  const outputDir = path.join(temporaryRoot, 'dist');
  fs.cpSync(path.join(ROOT_DIR, 'content', 'fixtures'), contentDir, { recursive: true });
  fs.writeFileSync(path.join(contentDir, 'posts', 'long-guide.md'), `---
notionId: fixture-long-guide
title: Long Guide With Table and TOC
date: 2026-05-02
updatedAt: 2026-05-02T00:00:00.000Z
excerpt: Structured long guide fixture
group: tech
tags:
  - guide
  - ux
cover: ""
aliases: []
---

## First Section

Some introductory prose.

### Nested Subsection

| Key | Value |
| --- | --- |
| A | 1 |

\`\`\`js
console.log('hi');
\`\`\`

## Second Section

Closing notes.

## 关于"有没有用" & '测试'

Quoted heading body.
`, 'utf8');

  const build = spawnSync(process.execPath, [BUILD_SCRIPT, '--content', contentDir, '--output', outputDir], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
  });
  assert.equal(build.status, 0, build.stderr || build.stdout);

  const home = fs.readFileSync(path.join(outputDir, 'index.html'), 'utf8');
  const faviconOut = fs.readFileSync(path.join(outputDir, 'favicon.svg'), 'utf8');
  assert.match(faviconOut, /fill="#f5f0eb" stroke="#d6d3d1"/);
  assert.match(faviconOut, /stroke="#272421"/);
  assert.doesNotMatch(faviconOut, /#c2410c/);
  assert.match(home, /<link rel="icon" type="image\/svg\+xml" href="favicon\.svg\?v=[a-f0-9]{8}">/);
  assert.match(home, /<h1 class="site-brand"><a class="logo" href="index\.html">Minliny<\/a><\/h1>/);
  assert.match(home, /<nav class="site-nav" aria-label="主导航">/);
  assert.match(home, /<nav class="group-nav" aria-label="文章分类">/);
  assert.match(home, /<a class="entry-link" href="posts\/long-guide\/">/);
  assert.match(home, /<div class="footer-label">联系与订阅<\/div>/);

  const guide = fs.readFileSync(path.join(outputDir, 'posts', 'long-guide', 'index.html'), 'utf8');
  assert.match(guide, /<link rel="icon" type="image\/svg\+xml" href="\.\.\/\.\.\/favicon\.svg\?v=[a-f0-9]{8}">/);
  assert.match(guide, /<div class="reading-progress" aria-hidden="true"><\/div>/);
  assert.match(guide, /<span class="post-group-badge">Tech<\/span>/);
  assert.match(guide, /<span class="post-reading-time">约 \d+ 分钟阅读<\/span>/);
  assert.match(guide, /<details class="post-toc">/);
  assert.match(guide, /href="#sec-1"/);
  assert.match(guide, /<a href="#sec-4">关于&quot;有没有用&quot; &amp; &#39;测试&#39;<\/a>/);
  assert.doesNotMatch(guide, /&amp;quot;|&amp;amp;|&amp;#39;/);
  assert.match(guide, /<div class="table-wrap"><table>/);
  assert.match(guide, /<div class="code-block" data-lang="js"><button class="copy-btn" type="button" data-default-label="复制" aria-label="复制代码">复制<\/button>/);
  assert.match(guide, /<nav class="post-pager" aria-label="文章导航">/);
  assert.match(guide, /class="post-pager-card post-pager-next"/);
  assert.match(guide, /<a href="#top">↑ 回到顶部<\/a>/);

  const appOut = fs.readFileSync(path.join(outputDir, 'runtime/app.js'), 'utf8');
  const themeOut = fs.readFileSync(path.join(outputDir, 'theme.js'), 'utf8');
  const cssOut = fs.readFileSync(path.join(outputDir, 'style.css'), 'utf8');
  assert.match(appOut, /data-theme-action="tone"/);
  assert.match(appOut, /data-theme-action="ink"/);
  assert.match(appOut, /clearTimeout/);
  assert.match(appOut, /preserveAspectRatio="xMaxYMin meet"/);
  assert.match(appOut, /class="ink-layer/);
  assert.doesNotMatch(appOut, /feGaussianBlur/);
  assert.doesNotMatch(appOut, /<animateTransform/);
  assert.match(themeOut, /prefers-color-scheme:\s*dark/);
  assert.match(cssOut, /--code-bg:/);
  assert.match(cssOut, /--ink-color:/);
  assert.doesNotMatch(cssOut, /backdrop-filter/);
  assert.doesNotMatch(cssOut, /mix-blend-mode/);
  assert.match(cssOut, /--syntax-keyword:#9e3b24/);
  assert.match(cssOut, /::selection/);
  assert.match(cssOut, /text-wrap:balance/);
  assert.match(cssOut, /animation-timeline:scroll\(root\)/);
  assert.match(cssOut, /\.code-block pre\{padding:38px 16px 14px/);
  assert.match(cssOut, /bambooSwayNear/);
  assert.doesNotMatch(cssOut, /#5a3010/);
  assert.match(cssOut, /\.table-wrap/);
  assert.match(cssOut, /\.mode-btn-tone/);
  assert.doesNotMatch(cssOut, /bamboo-ring/);
});
