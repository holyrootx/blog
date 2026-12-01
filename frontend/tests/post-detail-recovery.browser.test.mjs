import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

let server, browser, origin;
const apiBase = '/api/v1/blog/posts';
const post = id => ({
	id, categoryId: id + 10, categoryName: '검증', title: `검증 글 ${id}`, excerpt: '요약',
	content: `## 글 ${id} 목차\n\n글 ${id} 본문`, publishedAt: '2026-12-01T12:00:00', views: 1,
});
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const fail = route => route.fulfill({ status: 503, json: { success: false, message: '합성 오류' } });
const active = locator => locator.evaluate(element => document.activeElement === element);
const heading = (page, id) => page.getByRole('heading', { name: post(id).title, level: 1, exact: true });
const retryButton = page => page.getByRole('button', { name: '다시 시도', exact: true });
const retryPending = page => page.getByRole('button', { name: '다시 불러오는 중…', exact: true });
const relatedSection = page => page.locator('.post-related');
const moreRelated = page => relatedSection(page).getByRole('link', { name: /전체 보기/ });

before(async () => {
	server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { host: '127.0.0.1', port: 0 } });
	await server.listen();
	origin = new URL(server.resolvedUrls.local[0]).origin;
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });

async function setup(t, width) {
	const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
	const page = await context.newPage();
	page.setDefaultTimeout(5000);
	const reads = [], errors = [], handlers = new Map();
	const hold = path => {
		assert.equal(handlers.has(path), false);
		const gate = Promise.withResolvers();
		handlers.set(path, gate);
		return async () => {
			let timer;
			try {
				return await Promise.race([gate.promise, new Promise((_, reject) => {
					timer = setTimeout(() => reject(new Error(`HTTP handler not reached: ${path}`)), 5000);
				})]);
			} finally {
				clearTimeout(timer);
			}
		};
	};
	page.on('pageerror', error => errors.push(error.message));
	t.after(async () => { await context.close(); assert.deepEqual(errors, []); });
	await context.route('**/*', route => {
		const request = route.request();
		const { origin: source, pathname: path } = new URL(request.url());
		if (source !== origin || request.method() !== 'GET') return route.abort('blockedbyclient');
		if (!path.startsWith('/api/')) return route.continue();
		reads.push(path);
		const held = handlers.get(path);
		if (held) {
			handlers.delete(path);
			held.resolve(route);
			return;
		}
		const match = new RegExp(`^${apiBase}/(\\d+)(?:/(adjacent|related|comments))?$`).exec(path);
		if (!match) return ok(route);
		const id = Number(match[1]), part = match[2];
		if (part === 'adjacent') return ok(route, { previousPost: id > 1 ? post(id - 1) : null, nextPost: post(id + 1) });
		if (part === 'related') return ok(route, [post(id + 1)]);
		if (part === 'comments') return ok(route, { total: 0, items: [] });
		return ok(route, post(id));
	});
	const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
	const finish = async (route, data, status = 200) => {
		const response = page.waitForResponse(found => found.request() === route.request());
		await (status === 503 ? fail(route) : ok(route, data));
		await (await response).finished();
		await settle();
	};
	const open = id => page.goto(`${origin}/posts/${id}`);
	const navigate = id => page.evaluate(path => document.querySelector('#app').__vue_app__.config.globalProperties.$router.push(path), `/posts/${id}`);
	return { page, reads, hold, finish, open, navigate, settle };
}

for (const width of [1280, 390]) {
	test(`${width}px related cards load before the next article and only link to its known category`, async t => {
		const { page, hold, finish, open } = await setup(t, width);
		const oldRelated = hold(`${apiBase}/1/related`);
		const nextBody = hold(`${apiBase}/2`);
		await open(1);
		await heading(page, 1).waitFor();
		const next = page.getByRole('navigation', { name: '이전 글, 다음 글' }).getByRole('link', { name: /다음 글/ });
		await next.focus();
		await page.keyboard.press('Enter');
		await page.waitForURL('**/posts/2');
		await relatedSection(page).getByRole('heading', { name: post(3).title, exact: true }).waitFor();
		assert.equal(await heading(page, 1).count(), 0);
		assert.equal(await moreRelated(page).count(), 0);
		await finish(await oldRelated(), [post(91)]);
		await finish(await nextBody(), post(2));
		await heading(page, 2).waitFor();
		assert.equal(await page.getByText('글 2 본문', { exact: true }).count(), 1);
		assert.match(await page.locator('.post-toc').textContent(), /글 2 목차/);
		assert.equal(await relatedSection(page).getByRole('heading', { name: post(91).title, exact: true }).count(), 0);
		assert.equal(await moreRelated(page).getAttribute('href'), '/posts?category=12');
		await moreRelated(page).click();
		await page.waitForURL('**/posts?category=12');
	});

	test(`${width}px successive article failures allow one retry at a time and keep keyboard focus`, async t => {
		const { page, reads, hold, finish, open } = await setup(t, width);
		const path = `${apiBase}/1`;
		const first = hold(path);
		await open(1);
		await finish(await first(), null, 503);
		const button = retryButton(page);
		await button.focus();
		const retry = hold(path);
		await page.keyboard.press('Enter');
		const pending = retryPending(page);
		await pending.waitFor({ timeout: 2000 });
		assert.equal(await pending.getAttribute('aria-disabled'), 'true');
		assert.equal(await active(pending), true);
		await page.keyboard.press('Enter');
		await pending.evaluate(element => element.click());
		await finish(await retry(), null, 503);
		await button.waitFor();
		assert.equal(await active(button), true);
		assert.equal(reads.filter(read => read === path).length, 2);

		const recovered = hold(path);
		await page.keyboard.press('Enter');
		await finish(await recovered(), post(1));
		await heading(page, 1).waitFor();
		assert.equal(await active(heading(page, 1)), true);
		assert.equal(new URL(page.url()).pathname, '/posts/1');
		assert.equal(reads.filter(read => read === path).length, 3);
	});
}

test('a completed article without a category still links to the ordinary list', async t => {
	const { page, hold, finish, open } = await setup(t, 1280);
	const body = hold(`${apiBase}/1`);
	await open(1);
	await finish(await body(), { ...post(1), categoryId: null });
	await heading(page, 1).waitFor();
	assert.equal(await moreRelated(page).getAttribute('href'), '/posts');
});

for (const moved of [false, true]) {
	test(`a retry completing after focus moved outside leaves that focus alone (route change: ${moved})`, async t => {
		const { page, hold, finish, open, navigate } = await setup(t, 390);
		const path = `${apiBase}/1`;
		const initial = hold(path);
		await open(1);
		await finish(await initial(), null, 503);
		const request = hold(path);
		await retryButton(page).click();
		if (moved) await navigate(2);
		const outside = page.getByRole('button', { name: '메뉴', exact: true });
		await outside.focus();
		await finish(await request(), moved ? null : post(1), moved ? 503 : 200);
		await heading(page, moved ? 2 : 1).waitFor();
		assert.equal(await active(outside), true);
		assert.equal(await retryButton(page).count(), 0);
	});
}
