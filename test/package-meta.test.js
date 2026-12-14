/**
 * The Plugins-page metadata contract: the package icon and the detail document.
 *
 * dsh reads both from files, not from the card: a top-level `icon` in package.json
 * (SVG/PNG/JPEG/WebP, relative, at most 256 KiB, rendered as an image) is shown in
 * the Plugins list, the detail header and each component row, and the Markdown
 * detail document comes from the locale's `meta.detail` or the package README.
 * A file npm does not ship cannot be read, so the declarations and the `files`
 * list are part of the contract.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const MAX_ICON_BYTES = 256 * 1024;
const ICON_TYPES = new Map([
	['.svg', 'image/svg+xml'],
	['.png', 'image/png'],
	['.jpg', 'image/jpeg'],
	['.jpeg', 'image/jpeg'],
	['.webp', 'image/webp']
]);
const read = (file) => readFile(join(root, file), 'utf8');
const manifest = async () => JSON.parse(await read('package.json'));

/** Whether a relative path is covered by the package's `files` entries. */
function isShipped(files, path) {
	const segments = path.split('/');
	return files.some((entry) => entry === path || entry === segments[0] || entry === `${segments[0]}/`);
}

test('the package declares a shipped icon in a format and size dsh accepts', async () => {
	const pkg = await manifest();
	assert.equal(typeof pkg.icon, 'string', 'package.json must declare a top-level icon');
	assert.match(pkg.icon, /^\.\/[^/][^\\]*$/u, 'the icon is a relative path from the package root');
	assert.equal(pkg.icon.includes('..'), false);
	const extension = pkg.icon.slice(pkg.icon.lastIndexOf('.')).toLowerCase();
	assert.ok(ICON_TYPES.has(extension), `icon extension ${extension} is not SVG, PNG, JPEG or WebP`);
	const file = join(root, pkg.icon);
	const info = await stat(file);
	assert.equal(info.isFile(), true);
	assert.ok(info.size <= MAX_ICON_BYTES, `the icon is ${info.size} bytes, over the 256 KiB limit`);
	const iconPath = pkg.icon.replace(/^\.\//u, '');
	assert.ok(isShipped(pkg.files, iconPath), `${iconPath} must be covered by package.json "files"`);
});

test('the SVG icon is self-contained: no script and no external reference', async () => {
	const pkg = await manifest();
	const svg = await read(pkg.icon);
	assert.match(svg, /<svg[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/u, 'it is an SVG document');
	assert.equal(/<script\b/iu.test(svg), false, 'no script element');
	assert.equal(/<foreignObject\b/iu.test(svg), false, 'no foreignObject');
	assert.equal(/\son[a-z]+\s*=/iu.test(svg), false, 'no event-handler attribute');
	assert.equal(/\b(?:href|xlink:href)\s*=\s*["'](?:https?:|data:|file:|\/\/)/iu.test(svg), false, 'no external href');
	assert.equal(/\burl\(\s*["']?(?:https?:|file:|\/\/)/iu.test(svg), false, 'no external url()');
	assert.equal(/@import\b/iu.test(svg), false, 'no CSS import');
	assert.equal(/<image\b/iu.test(svg), false, 'no embedded image element');
});

test('both locales name a shipped Markdown detail document, and the READMEs ship', async () => {
	const pkg = await manifest();
	assert.ok(pkg.files.includes('README.md'), 'README.md must be shipped for the default detail document');
	assert.ok(pkg.files.includes('README.zh.md'), 'README.zh.md must be shipped for the Chinese document');
	for (const [language, expected] of [
		['en', 'README.md'],
		['zh', 'README.zh.md']
	]) {
		const locale = JSON.parse(await read(`locale/${language}.json`));
		const detail = locale.meta?.detail;
		assert.equal(detail, expected, `locale/${language}.json must declare meta.detail`);
		assert.match(detail, /\.(?:md|markdown)$/iu);
		assert.equal(
			detail
				.split('/')
				.some((segment) => segment === '' || segment === '.' || segment === '..'),
			false,
			'meta.detail must be a relative path inside the package'
		);
		assert.equal((await stat(join(root, detail))).isFile(), true, `${detail} must exist`);
		assert.ok(isShipped(pkg.files, detail), `${detail} must be covered by package.json "files"`);
	}
});

test('the locale metadata keeps the title and description dsh reads for the Plugins page', async () => {
	for (const language of ['en', 'zh']) {
		const locale = JSON.parse(await read(`locale/${language}.json`));
		assert.equal(typeof locale.meta?.title, 'string');
		assert.ok(locale.meta.title.length > 0);
		assert.equal(typeof locale.meta?.description, 'string');
		assert.ok(locale.meta.description.length > 0);
	}
});
