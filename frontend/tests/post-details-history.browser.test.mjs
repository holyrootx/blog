import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

const text = '표지판 뒤의 작은 돌다리가 오늘 다시 찾을 문단입니다.';
const summary = '접힌 산책 기록';
const paragraphs = (count, label) => Array.from({ length: count }, (_, i) => label + ' ' + (i + 1) + '. 길을 따라 계속 걸었습니다.');
const content = [
	'## 출발 지점', ...paragraphs(16, '출발 기록'),
	'<details>', '<summary>## ' + summary + '</summary>', ...paragraphs(5, '안쪽 기록'),
	text, '</details>',
	'<details>', '<summary>## 다른 기록</summary>', '### 다른 길', '다른 문단입니다.', '</details>',
	'다음 기록은 아래의 다음 글에서 이어집니다.',
].join('\n\n');
let server, browser, page, origin, bodyA, errors;

before(async () => {
	server = await createServer({
		root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		cacheDir: 'node_modules/.vite-post-details-history', plugins: [vue()],
		server: { host: '127.0.0.1', port: 0 },
	});
	await server.listen();
	origin = new URL(server.resolvedUrls.local[0]).origin;
	browser = await chromium.launch({
		headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
	});
});
after(async () => { await browser?.close(); await server?.close(); });

beforeEach(async () => {
	bodyA = content;
	errors = [];
	page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
	page.setDefaultTimeout(6000);
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/*', route => {
		const url = new URL(route.request().url());
		if (url.origin !== origin || route.request().method() !== 'GET') {
			return route.abort('blockedbyclient');
		}
		if (!url.pathname.startsWith('/api/')) {
			return route.continue();
		}
		const match = /^\/api\/v1\/blog\/posts\/(1|2)(?:\/(\w+))?$/.exec(url.pathname);
		let data = null;
		if (match) {
			const id = Number(match[1]);
			if (!match[2]) {
				data = { id, title: '산책 기록 ' + id, content: id === 1 ? bodyA : content,
					categoryId: 1, categoryName: '기록', publishedAt: '2026-10-15T00:00:00' };
			} else if (match[2] === 'adjacent') {
				data = { nextPost: id === 1 ? { id: 2, title: '산책 기록 2' } : null,
					previousPost: id === 2 ? { id: 1, title: '산책 기록 1' } : null };
			} else if (match[2] === 'comments') {
				data = { total: 0, items: [], hasNext: false };
			} else if (match[2] === 'related') {
				data = [];
			}
		}
		return route.fulfill({ json: { success: true, data } });
	});
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

const disclosures = () => page.locator('[data-reading-root] details.post-toggle');
const firstSummary = () => disclosures().first().locator('summary');
const openStates = () => disclosures().evaluateAll(nodes => nodes.map(node => node.open));
const position = () => page.evaluate(() => history.state.position);

async function visit(id, move) {
	const response = page.waitForResponse(origin + '/api/v1/blog/posts/' + id);
	await move();
	assert.equal(await (await response).finished(), null);
	await page.getByRole('heading', { name: '산책 기록 ' + id, exact: true }).waitFor();
	await page.locator('.comments__initial-skeleton').waitFor({ state: 'detached' });
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

const start = () => visit(1, () => page.goto(origin + '/posts/1'));
const adjacent = id => visit(id, () => page.locator('nav.post-nav a[href="/posts/' + id + '"]').click());
const back = id => visit(id, () => page.goBack());

function measureParagraph() {
	return page.getByText(text, { exact: true }).evaluate(paragraph => {
		const range = document.createRange();
		range.selectNodeContents(paragraph);
		const lines = Array.from(range.getClientRects()).filter(rect => rect.width && rect.height);
		return {
			open: paragraph.closest('details').open,
			visible: paragraph.checkVisibility({ contentVisibilityAuto: true }),
			readable: lines.length > 0 && lines.every(rect =>
				paragraph.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))),
			top: paragraph.getBoundingClientRect().top, y: scrollY, focus: document.activeElement.tagName,
		};
	});
}

test('Back restores the manually opened paragraph at the same readable position in its history entry', async t => {
	await start();
	await page.locator('.post-toc__link').filter({ hasText: summary }).click();
	await page.waitForURL(origin + '/posts/1#section-2');
	await firstSummary().click();
	await page.getByText(text, { exact: true }).evaluate(el => {
		scrollTo({ top: scrollY + el.getBoundingClientRect().top - 230, behavior: 'instant' });
	});
	const before = await measureParagraph();
	assert.ok(before.open && before.visible && before.readable);
	const nextLink = await page.locator('nav.post-nav a[href="/posts/2"]').boundingBox();
	assert.ok(nextLink && nextLink.y > 88 && nextLink.y + nextLink.height <= page.viewportSize().height);
	const entry = await position();
	await adjacent(2);
	assert.deepEqual(await openStates(), [false, false], '동일한 본문의 다른 글');
	await back(1);
	assert.equal(page.url(), origin + '/posts/1#section-2');
	assert.equal(await position(), entry);
	assert.deepEqual(await openStates(), [true, false]);
	await page.waitForFunction(y => Math.abs(scrollY - y) <= 1, before.y);
	const after = await measureParagraph();
	assert.ok(after.visible && after.readable);
	assert.ok(Math.abs(before.top - after.top) <= 1);
	assert.equal(after.focus, 'BODY');
	t.diagnostic(JSON.stringify({ before, after, entry }));
});

test('the same URL in a fresh entry starts closed and Back still honors the original entry', async () => {
	await start();
	await firstSummary().focus();
	await page.keyboard.press('Enter');
	assert.deepEqual(await openStates(), [true, false]);
	const original = await position();
	await adjacent(2);
	await adjacent(1);
	assert.notEqual(await position(), original);
	assert.deepEqual(await openStates(), [false, false]);
	await back(2);
	await back(1);
	assert.equal(await position(), original);
	assert.deepEqual(await openStates(), [true, false]);
});

test('a manually closed summary stays closed on the next return', async () => {
	await start();
	await firstSummary().click();
	await firstSummary().click();
	assert.deepEqual(await openStates(), [false, false]);
	await adjacent(2);
	await back(1);
	assert.deepEqual(await openStates(), [false, false]);
});

for (const focusTarget of ['menu', 'summary']) {
	test(`a fresh body discards the old choice while keeping focus on the unchanged ${focusTarget}`, async () => {
		await start();
		await firstSummary().click();
		await adjacent(2);
		bodyA = content.replace('출발 기록 1.', '새로 쓴 여정 1.');
		let release;
		const gate = new Promise(resolve => { release = resolve; });
		const resource = origin + '/api/v1/blog/posts/1';
		await page.route(resource, async route => { await gate; await route.fallback(); }, { times: 1 });
		const requested = page.waitForRequest(resource);
		await page.goBack();
		await requested;
		const focus = focusTarget === 'menu'
			? page.getByRole('button', { name: '메뉴', exact: true })
			: disclosures().nth(1).locator('summary');
		const response = page.waitForResponse(resource);
		let cachedStates;
		try {
			await firstSummary().waitFor();
			cachedStates = await openStates();
			await focus.focus();
		} finally {
			release();
		}
		assert.equal(await (await response).finished(), null);
		await page.getByText('새로 쓴 여정 1. 길을 따라 계속 걸었습니다.', { exact: true }).waitFor();
		assert.deepEqual(cachedStates, [true, false], '캐시의 이전 본문');
		assert.deepEqual(await openStates(), [false, false], '새로 받은 본문');
		assert.ok(await focus.evaluate(el => el === document.activeElement));
	});
}

test('a fresh inner heading link opens only its own disclosure', async () => {
	await start();
	await firstSummary().click();
	await adjacent(2);
	await adjacent(1);
	await page.evaluate(async () => {
		const router = (await import('/src/app/router/index.js')).default;
		await router.push('/posts/1#section-4');
	});
	await page.waitForURL(origin + '/posts/1#section-4');
	await page.waitForFunction(() => document.querySelector('#section-4').closest('details').open);
	assert.deepEqual(await openStates(), [false, true]);
});

test('Back and Forward between hashes honor opposite manual choices on the same article', async () => {
	await start();
	await firstSummary().click();
	await firstSummary().click();
	const original = await position();
	await page.locator('.post-toc__link').filter({ hasText: summary }).click();
	await page.waitForURL(origin + '/posts/1#section-2');
	await firstSummary().click();
	assert.deepEqual(await openStates(), [true, false]);
	await page.goBack();
	await page.waitForURL(origin + '/posts/1');
	await page.waitForFunction(() => !document.querySelector('details.post-toggle').open);
	assert.equal(await position(), original);
	assert.deepEqual(await openStates(), [false, false]);
	await page.goForward();
	await page.waitForURL(origin + '/posts/1#section-2');
	await page.waitForFunction(() => document.querySelector('details.post-toggle').open);
	assert.deepEqual(await openStates(), [true, false]);
});

for (const firstWasOpen of [false, true]) {
	test(`Back clears choices made only in another hash entry (first was open: ${firstWasOpen})`, async () => {
		await start();
		if (firstWasOpen) {
			await firstSummary().click();
		}
		const original = await position();
		await page.locator('.post-toc__link').filter({ hasText: '다른 기록' }).click();
		await page.waitForURL(origin + '/posts/1#section-3');
		assert.equal(await disclosures().nth(1).evaluate(el => el.open), false);
		await disclosures().nth(1).locator('summary').click();
		if (!firstWasOpen) {
			await firstSummary().click();
		}
		assert.equal(await disclosures().nth(1).evaluate(el => el.open), true);
		await page.goBack();
		await page.waitForURL(origin + '/posts/1');
		assert.equal(await position(), original);
		assert.deepEqual(await openStates(), [firstWasOpen, false]);
	});
}
