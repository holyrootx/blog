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

const adjacentRetry = page => page.getByRole('button', { name: '이전·다음 글 다시 시도', exact: true });
const adjacentError = page => page.getByRole('alert').filter({ hasText: '이전·다음 글을 불러오지 못했습니다.' });
const adjacentNav = page => page.getByRole('navigation', { name: '이전 글, 다음 글', exact: true });
const noNeighbors = { previousPost: null, nextPost: null };

test('adjacent retry after repeated failures fetches only the neighbors and opens the returned post', async t => {
	const { page, reads, hold, finish, open } = await setup(t, 1280);
	const body = `${apiBase}/1`;
	const adjacent = `${body}/adjacent`;
	const initial = hold(adjacent);
	await open(1);
	await heading(page, 1).waitFor();
	await finish(await initial(), null, 503);
	await adjacentError(page).waitFor();
	assert.equal(await adjacentNav(page).count(), 0);
	assert.equal(await page.getByText('글 1 본문', { exact: true }).isVisible(), true);

	const failedRetry = hold(adjacent);
	await adjacentRetry(page).click();
	const held = await failedRetry();
	assert.equal(await adjacentRetry(page).isDisabled(), true);
	await adjacentRetry(page).evaluate(button => button.click());
	await finish(held, null, 503);
	await adjacentError(page).waitFor();
	assert.equal(await adjacentRetry(page).isEnabled(), true);

	const successfulRetry = hold(adjacent);
	await adjacentRetry(page).click();
	await finish(await successfulRetry(), { previousPost: null, nextPost: post(2) });
	const link = adjacentNav(page).getByRole('link', { name: /다음 글.*검증 글 2/ });
	assert.equal(await link.getAttribute('href'), '/posts/2');
	assert.equal(await adjacentError(page).count(), 0);
	assert.equal(await adjacentRetry(page).count(), 0);
	assert.equal(reads.filter(path => path === body).length, 1);
	assert.equal(reads.filter(path => path === adjacent).length, 3);

	await link.click();
	await page.waitForURL('**/posts/2');
	await heading(page, 2).waitFor();
	assert.equal(await page.getByText('글 2 본문', { exact: true }).isVisible(), true);
});

for (const retried of [false, true]) {
	test(`adjacent empty success ${retried ? 'after retry' : 'on first visit'} keeps the article without navigation or retry`, async t => {
		const { page, reads, hold, finish, open } = await setup(t, 390);
		const body = `${apiBase}/1`;
		const adjacent = `${body}/adjacent`;
		let request = hold(adjacent);
		await open(1);
		await heading(page, 1).waitFor();
		if (retried) {
			await finish(await request(), null, 503);
			await adjacentError(page).waitFor();
			request = hold(adjacent);
			await adjacentRetry(page).click();
		}
		await finish(await request(), noNeighbors);
		assert.equal(await page.getByText('글 1 본문', { exact: true }).isVisible(), true);
		assert.equal(await adjacentNav(page).count(), 0);
		assert.equal(await adjacentError(page).count(), 0);
		assert.equal(await adjacentRetry(page).count(), 0);
		assert.equal(reads.filter(path => path === body).length, 1);
		assert.equal(reads.filter(path => path === adjacent).length, retried ? 2 : 1);
	});
}

test('a late adjacent retry keeps the next article and its cached navigation intact', async t => {
	const { page, hold, finish, open, navigate } = await setup(t, 1280);
	await open(2);
	const previous = adjacentNav(page).getByRole('link', { name: /이전 글.*검증 글 1/ });
	await previous.waitFor();
	const first = hold(`${apiBase}/1/adjacent`);
	await previous.click();
	await heading(page, 1).waitFor();
	await finish(await first(), null, 503);
	const retry = hold(`${apiBase}/1/adjacent`);
	await adjacentRetry(page).click();
	const late = await retry();

	const refresh = hold(`${apiBase}/2/adjacent`);
	await navigate(2);
	await heading(page, 2).waitFor();
	await finish(await refresh(), null, 503);
	await adjacentError(page).waitFor();
	await finish(late, { previousPost: null, nextPost: post(91) });
	assert.equal(await adjacentRetry(page).isEnabled(), true);
	assert.equal(await previous.getAttribute('href'), '/posts/1');
	assert.equal(await adjacentNav(page).getByRole('link', { name: /검증 글 91/ }).count(), 0);
});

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

async function mockPostClipboard(page) {
	await page.addInitScript(() => {
		const calls = [];
		const clipboard = {
			writeText: url => new Promise((resolve, reject) => calls.push({ url, resolve, reject })),
		};
		Object.defineProperty(navigator, 'clipboard', { value: clipboard });
		window.postClipboardFixture = { clipboard, calls };
	});
	const button = page.locator('.post-reactions button').filter({ has: page.locator('[aria-live="polite"]') });
	return {
		button,
		notice: () => button.innerText(),
		urls: () => page.evaluate(() => window.postClipboardFixture.calls.map(call => call.url)),
		async press() {
			assert.equal(await page.evaluate(() => navigator.clipboard === window.postClipboardFixture?.clipboard), true);
			await button.press('Enter');
		},
		async finish(index, succeeds) {
			await page.evaluate(({ index, succeeds }) => {
				const call = window.postClipboardFixture.calls[index];
				if (succeeds) call.resolve();
				else call.reject(new DOMException('합성 거부', 'NotAllowedError'));
			}, { index, succeeds });
		},
	};
}

async function freezeShareClock(page) {
	const time = Date.parse('2026-12-01T12:00:00Z');
	await page.clock.install({ time });
	await page.clock.pauseAt(time + 10000);
}

test('a single share shows either result for two seconds', async t => {
	const { page, open } = await setup(t, 1280);
	const clipboard = await mockPostClipboard(page);
	await open(1);
	await heading(page, 1).waitFor();
	await freezeShareClock(page);
	for (const [index, succeeds] of [true, false].entries()) {
		await clipboard.press();
		await clipboard.finish(index, succeeds);
		const expected = succeeds ? '복사했어요' : '복사 안 됨';
		assert.equal(await clipboard.notice(), expected);
		await page.clock.runFor(1999);
		assert.equal(await clipboard.notice(), expected);
		await page.clock.runFor(1);
		assert.equal(await clipboard.notice(), '공유');
	}
	assert.deepEqual(await clipboard.urls(), [page.url(), page.url()]);
});

for (const latestSucceeds of [true, false]) {
	test(`a late share ${latestSucceeds ? 'refusal' : 'success'} cannot overwrite the latest result`, async t => {
		const { page, open } = await setup(t, latestSucceeds ? 1280 : 390);
		const clipboard = await mockPostClipboard(page);
		await open(1);
		await clipboard.press();
		await clipboard.press();
		await clipboard.finish(1, latestSucceeds);
		const expected = latestSucceeds ? '복사했어요' : '복사 안 됨';
		assert.equal(await clipboard.notice(), expected);
		await clipboard.finish(0, !latestSucceeds);
		assert.deepEqual(await clipboard.urls(), [page.url(), page.url()]);
		assert.equal(await clipboard.notice(), expected);
	});
}

test('an earlier share cannot clear the latest result before its two seconds end', async t => {
	const { page, open } = await setup(t, 390);
	const clipboard = await mockPostClipboard(page);
	await open(1);
	await clipboard.press();
	await clipboard.press();
	await freezeShareClock(page);
	await clipboard.finish(0, false);
	await page.clock.runFor(1000);
	await clipboard.finish(1, true);
	assert.equal(await clipboard.notice(), '복사했어요');
	await page.clock.runFor(1000);
	assert.equal(await clipboard.notice(), '복사했어요');
	await page.clock.runFor(999);
	assert.equal(await clipboard.notice(), '복사했어요');
	await page.clock.runFor(1);
	assert.equal(await clipboard.notice(), '공유');
});

for (const oldSucceeds of [true, false]) {
	test(`old share ${oldSucceeds ? 'success' : 'refusal'} cannot change a cached article's notice`, async t => {
		const { page, hold, finish, open, navigate } = await setup(t, oldSucceeds ? 1280 : 390);
		const clipboard = await mockPostClipboard(page);
		await open(2);
		await heading(page, 2).waitFor();
		await navigate(1);
		await heading(page, 1).waitFor();
		await clipboard.button.evaluate(button => { window.shareButtonBeforeNavigation = button; });
		await clipboard.press();
		const nextBody = hold(`${apiBase}/2`);
		await navigate(2);
		await heading(page, 2).waitFor();
		assert.equal(await clipboard.button.evaluate(button => button === window.shareButtonBeforeNavigation), true);
		try {
			let expected = '공유';
			if (!oldSucceeds) {
				await clipboard.press();
				await clipboard.finish(1, true);
				expected = '복사했어요';
			}
			assert.equal(await clipboard.notice(), expected);
			await clipboard.finish(0, oldSucceeds);
			assert.deepEqual(await clipboard.urls(), oldSucceeds ? [`${origin}/posts/1`] : [`${origin}/posts/1`, `${origin}/posts/2`]);
			assert.equal(new URL(page.url()).pathname, '/posts/2');
			assert.equal(await clipboard.notice(), expected);
		} finally {
			await finish(await nextBody(), post(2));
		}
	});
}

test('a cached round trip clears the previous share notice and does not revive a pending copy', async t => {
	const { page, open, navigate } = await setup(t, 390);
	const clipboard = await mockPostClipboard(page);
	await open(2);
	await heading(page, 2).waitFor();
	await navigate(1);
	await heading(page, 1).waitFor();
	await clipboard.button.evaluate(button => { window.shareButtonBeforeNavigation = button; });
	await clipboard.press();
	await clipboard.finish(0, true);
	assert.equal(await clipboard.notice(), '복사했어요');

	await navigate(2);
	await heading(page, 2).waitFor();
	const moved = await clipboard.notice();
	await navigate(1);
	await heading(page, 1).waitFor();
	await clipboard.press();
	await navigate(2);
	await heading(page, 2).waitFor();
	await navigate(1);
	await heading(page, 1).waitFor();
	assert.equal(await clipboard.button.evaluate(button => button === window.shareButtonBeforeNavigation), true);
	await clipboard.finish(1, false);
	assert.deepEqual(await clipboard.urls(), [`${origin}/posts/1`, `${origin}/posts/1`]);
	assert.deepEqual([moved, await clipboard.notice()], ['공유', '공유']);
});
