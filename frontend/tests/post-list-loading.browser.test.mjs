import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

let server, browser, page, errors, listRequests, heldLists, heldRecommendations, recommendationWaiters;
const ok = (route, data) => route.fulfill({ json: { success: true, data } });
const emptyResult = { items: [], totalElements: 0, totalPages: 0 };
const post = (id, title) => ({
	id, title, categoryId: 1, categoryName: '개발', views: 1,
	publishedAt: '2026-01-01T12:00:00', thumbnailImageUrl: null,
});
const list = () => page.locator('.post-list');
const fallback = () => page.locator('.post-list__fallback');

before(async () => {
	const port = Number(process.env.POST_LIST_TEST_PORT ?? 0);
	server = await createServer({
		root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		cacheDir: 'node_modules/.vite-post-list-loading', plugins: [vue()],
		server: { host: '127.0.0.1', port, strictPort: port !== 0 },
	});
	await server.listen();
	browser = await chromium.launch({
		headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
	});
});
after(async () => { await browser?.close(); await server?.close(); });
beforeEach(async () => {
	errors = []; listRequests = []; heldLists = new Map();
	heldRecommendations = []; recommendationWaiters = new Map();
	page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
	page.setDefaultTimeout(5000);
	page.on('pageerror', error => errors.push(error.message));
	const origin = new URL(server.resolvedUrls.local[0]).origin;
	await page.route('**/*', route => {
		const url = new URL(route.request().url());
		if (url.origin !== origin) {
			return route.abort('blockedbyclient');
		}
		if (url.pathname === '/api/v1/blog/posts') {
			const keyword = url.searchParams.get('q') ?? '';
			listRequests.push(keyword);
			if (heldLists.has(keyword)) {
				heldLists.get(keyword)(route);
				return;
			}
			return ok(route, emptyResult);
		}
		if (url.pathname === '/api/v1/blog/home/posts') {
			const index = heldRecommendations.push(route) - 1;
			recommendationWaiters.get(index)?.(route);
			return;
		}
		if (url.pathname.startsWith('/api/v1/')) {
			return ok(route, []);
		}
		return route.continue();
	});
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

function waitForRecommendation(index = 0) {
	if (heldRecommendations[index]) {
		return Promise.resolve(heldRecommendations[index]);
	}
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`recommendation request ${index} was not sent`)), 5000);
		recommendationWaiters.set(index, route => { clearTimeout(timer); resolve(route); });
	});
}

async function navigate(path) {
	await page.evaluate(path => document.querySelector('#app').__vue_app__
		.config.globalProperties.$router.push(path), path);
}

function holdNextList(keyword) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('list refresh was not sent')), 5000);
		heldLists.set(keyword, route => { clearTimeout(timer); resolve(route); });
	});
}

async function finish(route, data, status = 200) {
	const received = page.waitForResponse(response => response.url() === route.request().url());
	if (status === 200) {
		await ok(route, data);
	} else {
		await route.fulfill({ status, json: { success: false, code: 'REQUEST_FAILED', message: '조회 실패' } });
	}
	await (await received).finished();
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function openPaginatedList(width = 1280) {
	await page.setViewportSize({ width, height: 900 });
	const initial = holdNextList('');
	await page.goto(server.resolvedUrls.local[0] + 'posts');
	await finish(await initial, pageResults(1));
	const pager = list().getByRole('navigation', { name: '페이지' });
	const second = pager.getByRole('link', { name: '2', exact: true });
	for (let tabs = 0; tabs < 50 && !await hasFocus(second); tabs++) {
		await page.keyboard.press('Tab');
	}
	assert.ok(await hasFocus(second));
	return pager;
}

function pageResults(number) {
	return {
		items: Array.from({ length: 12 }, (_, index) => post(number * 100 + index, `${number}쪽 글 ${index + 1}`)),
		totalElements: 36, totalPages: 3,
	};
}

function hasFocus(locator) {
	return locator.evaluate(element => element === document.activeElement);
}

async function requestPage(number) {
	const pending = holdNextList('');
	await page.keyboard.press('Enter');
	const route = await pending;
	assert.equal(route.request().method(), 'GET');
	assert.equal(new URL(route.request().url()).searchParams.get('page'), String(number - 1));
	return route;
}

for (const width of [390, 1280]) {
	test(`${width}px keyboard pagination puts the first new post next in the tab order`, async () => {
		const pager = await openPaginatedList(width);
		await finish(await requestPage(2), pageResults(2));
		assert.equal(new URL(page.url()).search, '?page=2');
		assert.deepEqual(await pager.locator('[aria-current="page"]').allTextContents(), ['2']);
		const landedInResults = await hasFocus(list().locator(':scope > .post-grid'));
		await page.keyboard.press('Tab');
		const first = list().getByRole('link').filter({ has: page.getByRole('heading', { name: '2쪽 글 1', exact: true }) });
		assert.ok(await hasFocus(first), '다음 Tab으로 2쪽 첫 글에 도달한다');
		assert.equal(await first.getAttribute('href'), '/posts/200');
		assert.ok(landedInResults);
		assert.deepEqual(listRequests, ['', '']);
	});
}

test('a delayed page keeps focus on the next pager link when the reader tabs away', async () => {
	const pager = await openPaginatedList();
	const second = await requestPage(2);
	await page.keyboard.press('Tab');
	const third = pager.getByRole('link', { name: '3', exact: true });
	assert.ok(await hasFocus(third));
	await finish(second, pageResults(2));
	await list().getByRole('heading', { name: '2쪽 글 1', exact: true }).waitFor();
	assert.ok(await hasFocus(third));
});

test('the earlier page response cannot take focus after another keyboard page change', async () => {
	const pager = await openPaginatedList();
	const second = await requestPage(2);
	await page.keyboard.press('Tab');
	assert.ok(await hasFocus(pager.getByRole('link', { name: '3', exact: true })));
	await finish(await requestPage(3), pageResults(3));
	await page.keyboard.press('Tab');
	const first = list().getByRole('link').filter({ has: page.getByRole('heading', { name: '3쪽 글 1', exact: true }) });
	await finish(second, pageResults(2));
	assert.equal(new URL(page.url()).search, '?page=3');
	assert.deepEqual(await pager.locator('[aria-current="page"]').allTextContents(), ['3']);
	assert.ok(await hasFocus(first));
});

test('a failed keyboard page change keeps the retry action reachable', async () => {
	await openPaginatedList();
	await finish(await requestPage(2), null, 503);
	await list().getByRole('alert').waitFor();
	assert.equal(await list().locator('.post-card').count(), 0);
	const retry = list().getByRole('button', { name: '다시 시도' });
	await retry.waitFor();
	if (!await hasFocus(retry)) {
		await page.keyboard.press('Shift+Tab');
	}
	assert.ok(await hasFocus(retry));
	await finish(await requestPage(2), pageResults(2));
	assert.ok(await hasFocus(list().getByRole('heading', { name: '전체 글', exact: true })));
});

test('pointer navigation and history keep native focus, and a cached keyboard page focuses its visible results once', async () => {
	const pager = await openPaginatedList();
	const second = pager.getByRole('link', { name: '2', exact: true });
	const firstPage = pager.getByRole('link', { name: '1', exact: true });
	const pointerRequest = holdNextList('');
	await second.click();
	await finish(await pointerRequest, pageResults(2));
	assert.ok(await hasFocus(second));
	const backRequest = holdNextList('');
	await page.goBack();
	await finish(await backRequest, pageResults(1));
	assert.equal(new URL(page.url()).search, '');
	assert.equal(await firstPage.getAttribute('aria-current'), 'page');

	await second.focus();
	const refresh = await requestPage(2);
	const results = list().getByRole('region', { name: '2쪽 글 목록' });
	assert.ok(await hasFocus(results));
	await page.keyboard.press('Tab');
	const first = results.getByRole('link').first();
	assert.equal(await first.getAttribute('href'), '/posts/200');
	assert.ok(await hasFocus(first));
	await finish(refresh, pageResults(2));
	assert.ok(await hasFocus(first));
});

/** 첫 조회가 실패하면 실패 안내만 보인다. 조회에 성공해 비었을 때의 문구가 함께 나오면 독자는 글이 없다고 오해한다 */
async function expectFailureOnly(emptyCopy) {
	assert.equal((await list().getByRole('alert').textContent()).trim(), '글을 불러오지 못했습니다.');
	assert.equal(await list().getByText(emptyCopy, { exact: true }).count(), 0);
}

async function expectEmpty(keyword) {
	// 빈 문구는 카테고리보다 먼저 그려질 수 있다. 목록 전체의 완료 상태는 따로 기다린다.
	const readyList = page.locator('.post-list[aria-busy="false"]');
	await readyList.getByText(`‘${keyword}’ 검색 결과가 없습니다.`, { exact: true }).waitFor();
	assert.equal(await list().locator(':scope > .post-grid .post-card--skeleton').count(), 0);
	assert.equal(await page.locator('.post-list__count').textContent(), '0편');
}

for (const width of [1280, 390]) {
	for (const [requestedPage, lastPage] of [[2, 1], [28, 13]]) {
		test(`${width}px opens the last available page ${lastPage} only after choosing its link from page ${requestedPage}`, async () => {
			await page.setViewportSize({ width, height: 900 });
			const filters = { category: '1', sort: 'popular', q: '스프링' };
			const queries = [];
			const totalElements = (lastPage - 1) * 12 + 1;
			await page.route('**/api/v1/blog/posts?*', route => {
				const query = Object.fromEntries(new URL(route.request().url()).searchParams);
				queries.push(query);
				return ok(route, {
					items: query.page === String(lastPage - 1) ? [post(3, '마지막 쪽 글')] : [],
					totalElements, totalPages: lastPage,
				});
			});
			const path = `posts?${new URLSearchParams({ page: String(requestedPage), ...filters })}`;
			await page.goto(server.resolvedUrls.local[0] + path);

			const link = list().getByRole('link', { name: `마지막 ${lastPage}쪽으로 가기`, exact: true });
			await link.waitFor({ timeout: 2000 });
			await list().getByText(`현재 조건의 글은 ${lastPage}쪽까지 있습니다.`, { exact: true }).waitFor();
			assert.equal(await list().getByText('‘스프링’ 검색 결과가 없습니다.', { exact: true }).count(), 0);
			assert.equal(await list().getByRole('navigation', { name: '페이지' }).count(), 0);
			assert.equal(await fallback().count(), 0);
			assert.equal(heldRecommendations.length, 0);
			assert.equal(new URL(page.url()).searchParams.get('page'), String(requestedPage));
			assert.equal(queries.length, 1);
			const linkQuery = Object.fromEntries(new URL(await link.getAttribute('href'), page.url()).searchParams);
			assert.deepEqual(linkQuery, lastPage === 1 ? filters : { page: String(lastPage), ...filters });

			await link.focus();
			await page.keyboard.press('Enter');
			await list().getByRole('heading', { name: '마지막 쪽 글', exact: true }).waitFor();
			assert.deepEqual(queries, [requestedPage, lastPage].map(number => ({
				page: String(number - 1), size: '12', categoryId: '1', sort: 'popular', q: '스프링',
			})));
			assert.equal(await link.count(), 0);
			assert.equal(heldRecommendations.length, 0);
		});
	}
}

test('zero search results on a later page keep the empty message and recommendation', async () => {
	const categoriesUrl = '**/api/v1/blog/categories';
	const releaseCategories = Promise.withResolvers();
	await page.route(categoriesUrl, async route => {
		await releaseCategories.promise;
		await ok(route, []);
	});
	await page.goto(`${server.resolvedUrls.local[0]}posts?page=2&q=missing`);
	await list().getByText('‘missing’ 검색 결과가 없습니다.', { exact: true }).waitFor();
	const recommendation = await waitForRecommendation();
	assert.equal(await list().getAttribute('aria-busy'), 'true');
	assert.equal(await list().getByRole('alert').count(), 0);
	assert.equal(await fallback().getAttribute('aria-busy'), 'true');
	assert.equal(await fallback().getByRole('link').count(), 0);

	const categoriesResponse = page.waitForResponse(categoriesUrl);
	releaseCategories.resolve();
	const response = await categoriesResponse;
	assert.equal(response.status(), 200);
	assert.equal(await response.finished(), null);
	await expectEmpty('missing');
	assert.equal(await list().locator(':scope > .post-grid a.post-card').count(), 0);
	assert.equal(await fallback().getAttribute('aria-busy'), 'true');
	assert.equal(await fallback().getByRole('link').count(), 0);

	await finish(recommendation, [post(9, '추천 글')]);
	await fallback().getByRole('heading', { name: '추천 글', exact: true }).waitFor();
	assert.equal(await fallback().getAttribute('aria-busy'), 'false');
	assert.equal(await list().getByRole('link', { name: /마지막.*쪽으로 가기/ }).count(), 0);
	assert.equal(new URL(page.url()).searchParams.get('page'), '2');
});

test('a failed later page only offers retry until a successful response establishes the last page', async () => {
	const initial = holdNextList('missing');
	await page.goto(`${server.resolvedUrls.local[0]}posts?page=2&q=missing`);
	await finish(await initial, null, 503);
	const retry = list().getByRole('button', { name: '다시 시도', exact: true });
	await retry.waitFor();
	await expectFailureOnly('‘missing’ 검색 결과가 없습니다.');
	const link = list().getByRole('link', { name: '마지막 1쪽으로 가기', exact: true });
	assert.equal(await link.count(), 0);
	assert.equal(heldRecommendations.length, 0);
	const retryResponse = holdNextList('missing');
	await retry.click();
	await finish(await retryResponse, { items: [], totalElements: 1, totalPages: 1 });
	await link.waitFor();
	assert.equal(await retry.count(), 0);
	assert.equal(heldRecommendations.length, 0);
	assert.equal(new URL(page.url()).searchParams.get('page'), '2');
});

test('a failed first list shows only the failure until a successful empty response says there are no posts', async () => {
	const initial = holdNextList('');
	await page.goto(`${server.resolvedUrls.local[0]}posts`);
	await finish(await initial, null, 503);
	const retry = list().getByRole('button', { name: '다시 시도', exact: true });
	await retry.waitFor();
	await expectFailureOnly('아직 글이 없습니다.');

	const retryResponse = holdNextList('');
	await retry.click();
	await finish(await retryResponse, emptyResult);
	await list().getByText('아직 글이 없습니다.', { exact: true }).waitFor();
	assert.equal(await list().getByRole('alert').count(), 0);
	assert.equal(await retry.count(), 0);
});

test('an older search cannot show a last-page link over the current results', async () => {
	const initial = holdNextList('first');
	await page.goto(`${server.resolvedUrls.local[0]}posts?page=2&q=first`);
	const old = await initial;
	const next = holdNextList('second');
	await navigate('/posts?q=second');
	await finish(await next, { items: [post(2, '지금 찾은 글')], totalElements: 1, totalPages: 1 });
	await finish(old, { items: [], totalElements: 1, totalPages: 1 });
	await list().getByRole('heading', { name: '지금 찾은 글', exact: true }).waitFor();
	assert.equal(await list().getByRole('link', { name: /마지막.*쪽으로 가기/ }).count(), 0);
	assert.equal(heldRecommendations.length, 0);
});

for (const width of [1280, 390]) {
	for (const cached of [false, true]) {
		test(`${width}px retries the same filtered second page after a ${cached ? 'cached' : 'cold'} failure`, { timeout: 15000 }, async () => {
			await page.setViewportSize({ width, height: 900 });
			const secondPage = { items: [post(2, '둘째 쪽 글')], totalElements: 25, totalPages: 3 };
			const retryRequest = Promise.withResolvers();
			const queries = [];
			await page.route('**/api/v1/blog/categories', route => ok(route, [{ id: 1, name: '개발' }]));
			await page.route('**/api/v1/blog/posts?*', route => {
				const { searchParams } = new URL(route.request().url());
				if (searchParams.get('page') !== '1') {
					return ok(route, { ...secondPage, items: [post(1, '첫째 쪽 글')] });
				}
				const attempt = queries.push(Object.fromEntries(searchParams));
				if (cached && attempt === 1) {
					return ok(route, secondPage);
				}
				if (attempt === (cached ? 2 : 1)) {
					return route.fulfill({ status: 503, json: { success: false, message: '조회 실패' } });
				}
				if (attempt === (cached ? 3 : 2)) {
					retryRequest.resolve(route);
					return;
				}
				return route.abort();
			});
			const query = new URLSearchParams({ category: '1', sort: 'popular', q: '스프링' });
			const pager = list().getByRole('navigation', { name: '페이지' });
			const clickPage = number => pager.getByRole('link', { name: String(number), exact: true }).click();
			const first = list().getByRole('heading', { name: '첫째 쪽 글', exact: true });
			const second = list().getByRole('heading', { name: '둘째 쪽 글', exact: true });
			await page.goto(`${server.resolvedUrls.local[0]}posts?${query}`);
			await first.waitFor();
			if (cached) {
				await clickPage(2);
				await second.waitFor();
				await clickPage(1);
				await first.waitFor();
			}

			const failed = page.waitForResponse(response => response.status() === 503 &&
				new URL(response.url()).pathname === '/api/v1/blog/posts');
			await clickPage(2);
			await (await failed).finished();
			await page.waitForFunction(() => document.querySelector('.post-list')?.getAttribute('aria-busy') === 'false');
			const retry = list().getByRole('button', { name: '다시 시도', exact: true });
			await retry.waitFor({ timeout: 2000 });
			const destination = page.url();
			assert.equal(new URL(destination).searchParams.get('page'), '2');
			assert.equal(await second.isVisible(), cached);
			assert.equal(await pager.isVisible(), cached);
			await retry.focus();
			await page.keyboard.press('Enter');
			const held = await retryRequest.promise;
			const pending = list().getByRole('button', { name: '다시 불러오는 중…', exact: true });
			await pending.waitFor();
			assert.equal(await pending.getAttribute('aria-disabled'), 'true');
			assert.equal(await pending.evaluate(element => element === document.activeElement), true);
			await page.keyboard.press('Enter');
			await pending.evaluate(element => element.click());
			assert.equal(await second.isVisible(), cached);
			assert.equal(await pager.isVisible(), cached);
			const clear = list().getByRole('button', { name: '검색 지우기', exact: true });
			if (cached) {
				await clear.focus();
				assert.equal(await clear.evaluate(element => element === document.activeElement), true);
			}
			await finish(held, secondPage);
			await second.waitFor();
			await pending.waitFor({ state: 'detached' });
			const heading = list().getByRole('heading', { level: 1 });
			assert.equal(await (cached ? clear : heading).evaluate(element => element === document.activeElement), true);
			assert.equal(await pager.getByRole('link', { name: '2', exact: true }).getAttribute('aria-current'), 'page');
			assert.equal(await retry.count(), 0);
			assert.equal(page.url(), destination);
			assert.deepEqual(queries, Array.from({ length: cached ? 3 : 2 }, () => ({
				page: '1', size: '12', sort: 'popular', categoryId: '1', q: '스프링',
			})));
			assert.equal(heldRecommendations.length, 0);
		});
	}
}

test('an old retry failure cannot replace the current search or move its focus', async () => {
	const initial = holdNextList('first');
	await page.goto(`${server.resolvedUrls.local[0]}posts?q=first`);
	await finish(await initial, null, 503);
	const pendingRetry = holdNextList('first');
	await list().getByRole('button', { name: '다시 시도', exact: true }).click();
	const old = await pendingRetry;
	const next = holdNextList('second');
	await navigate('/posts?q=second');
	await finish(await next, { items: [post(2, '새 검색의 글')], totalElements: 1, totalPages: 1 });
	const clear = list().getByRole('button', { name: '검색 지우기', exact: true });
	await clear.focus();
	await finish(old, null, 503);

	await list().getByRole('heading', { name: '새 검색의 글', exact: true }).waitFor();
	assert.equal(await clear.evaluate(element => element === document.activeElement), true);
	assert.equal(await list().getByRole('alert').count(), 0);
	assert.equal(await list().getByRole('button', { name: '다시 시도', exact: true }).count(), 0);
	assert.deepEqual(listRequests, ['first', 'first', 'second']);
});

test('retrying a cached empty search keeps its independent recommendation request', async () => {
	await page.goto(`${server.resolvedUrls.local[0]}posts?q=missing`);
	await finish(await waitForRecommendation(), [post(9, '캐시된 추천')]);
	await page.getByRole('link', { name: '개인정보처리방침', exact: true }).click();
	await page.waitForURL('**/privacy');
	const refresh = holdNextList('missing');
	await page.goBack();
	const recommendation = await waitForRecommendation(1);
	await finish(await refresh, null, 503);

	const pendingRetry = holdNextList('missing');
	const retry = list().getByRole('button', { name: '다시 시도', exact: true });
	await retry.click();
	const held = await pendingRetry;
	await fallback().getByRole('heading', { name: '캐시된 추천', exact: true }).waitFor();
	assert.equal(heldRecommendations.length, 2);
	await finish(held, emptyResult);
	await retry.waitFor({ state: 'detached' });
	await finish(recommendation, [post(10, '새 추천')]);
	await expectEmpty('missing');
	await fallback().getByRole('heading', { name: '새 추천', exact: true }).waitFor();
	assert.equal(heldRecommendations.length, 2);
	assert.deepEqual(listRequests, ['missing', 'missing', 'missing']);
});

for (const width of [1280, 390]) {
	test(`${width}px empty search finishes while the recommendation HTTP response is held`, async () => {
		await page.setViewportSize({ width, height: 900 });
		await page.emulateMedia({ reducedMotion: 'reduce' });
		await page.goto(`${server.resolvedUrls.local[0]}posts?q=missing`);
		const held = await waitForRecommendation();
		await expectEmpty('missing');
		assert.equal(await fallback().getAttribute('aria-busy'), 'true');
		assert.equal(await fallback().locator('.post-card--skeleton').count(), 4);
		assert.equal(await fallback().locator('.post-grid').getAttribute('aria-hidden'), 'true');
		assert.equal(await fallback().locator('.ui-skeleton').first()
			.evaluate(element => getComputedStyle(element).animationName), 'none');
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
		if (process.env.QA_SCREENSHOT_DIR) {
			await mkdir(process.env.QA_SCREENSHOT_DIR, { recursive: true });
			await page.screenshot({ path: `${process.env.QA_SCREENSHOT_DIR}/empty-search-${width}.png`, fullPage: true });
		}
		await ok(held, [post(9, '추천 글')]);
		await fallback().getByRole('heading', { name: '추천 글', exact: true }).waitFor();
		assert.equal(await fallback().getAttribute('aria-busy'), 'false');
		assert.equal(await fallback().locator('.post-card--skeleton').count(), 0);
	});
}

test('a failed recommendation HTTP response does not turn an empty search into an error', async () => {
	await page.goto(`${server.resolvedUrls.local[0]}posts?q=missing`);
	const held = await waitForRecommendation();
	await expectEmpty('missing');
	await finish(held, null, 500);
	await fallback().waitFor({ state: 'hidden' });
	await expectEmpty('missing');
	assert.equal(await list().getByRole('alert').count(), 0);
});

for (const order of ['before', 'after']) {
	test(`an old search recommendation arriving ${order} the current one cannot replace it`, async () => {
		await page.goto(`${server.resolvedUrls.local[0]}posts?q=first`);
		const old = await waitForRecommendation();
		await navigate('/posts?q=second');
		const current = await waitForRecommendation(1);
		await expectEmpty('second');
		if (order === 'before') {
			await finish(old, [post(99, '이전 추천')]);
			assert.equal(await fallback().getAttribute('aria-busy'), 'true');
			assert.equal(await list().getByRole('heading', { name: '이전 추천', exact: true }).count(), 0);
		}
		await finish(current, [post(10, '현재 추천')]);
		if (order === 'after') {
			await finish(old, [post(99, '이전 추천')]);
		}
		await fallback().getByRole('heading', { name: '현재 추천', exact: true }).waitFor();
		assert.equal(await list().getByRole('heading', { name: '이전 추천', exact: true }).count(), 0);
		assert.equal(await fallback().getAttribute('aria-busy'), 'false');
	});
}

test('back navigation restores cached empty results while refreshing and ignores both older recommendations', async () => {
	await page.goto(`${server.resolvedUrls.local[0]}posts?q=first`);
	const first = await waitForRecommendation();
	await navigate('/posts?q=second');
	const second = await waitForRecommendation(1);
	const listRefresh = holdNextList('first');
	await page.goBack();
	const current = await waitForRecommendation(2);
	const refreshing = await listRefresh;
	await expectEmpty('first');
	await finish(current, [post(10, '돌아온 검색의 추천')]);
	await finish(first, [post(98, '첫 요청의 늦은 추천')]);
	await finish(second, [post(99, '다른 검색의 늦은 추천')]);
	await finish(refreshing, emptyResult);
	await fallback().getByRole('heading', { name: '돌아온 검색의 추천', exact: true }).waitFor();
	assert.equal(await list().getByRole('heading', { name: /늦은 추천/ }).count(), 0);
	assert.deepEqual(listRequests, ['first', 'second', 'first']);
	assert.equal(heldRecommendations.length, 3);
});

test('a recommendation from an unmounted list cannot enter a remounted cached search', async () => {
	await page.goto(`${server.resolvedUrls.local[0]}posts?q=missing`);
	const old = await waitForRecommendation();
	await page.getByRole('link', { name: '개인정보처리방침', exact: true }).click();
	await page.waitForURL('**/privacy');
	await list().waitFor({ state: 'hidden' });
	assert.equal(await list().count(), 0);
	const listRefresh = holdNextList('missing');
	await page.goBack();
	const current = await waitForRecommendation(1);
	const refreshing = await listRefresh;
	await expectEmpty('missing');
	await finish(old, [post(99, '떠난 화면의 추천')]);
	assert.equal(await fallback().getAttribute('aria-busy'), 'true');
	assert.equal(await list().getByRole('heading', { name: '떠난 화면의 추천', exact: true }).count(), 0);
	await finish(current, [post(10, '새 화면의 추천')]);
	await finish(refreshing, emptyResult);
	await fallback().getByRole('heading', { name: '새 화면의 추천', exact: true }).waitFor();
	assert.equal(heldRecommendations.length, 2);
});

test('cached search and recommendations remain visible when both refresh requests fail', async () => {
	await page.goto(`${server.resolvedUrls.local[0]}posts?q=missing`);
	await finish(await waitForRecommendation(), [post(9, '캐시된 추천')]);
	await page.getByRole('link', { name: '개인정보처리방침', exact: true }).click();
	await page.waitForURL('**/privacy');
	await list().waitFor({ state: 'hidden' });
	const listRefresh = holdNextList('missing');
	await page.goBack();
	const recommendation = await waitForRecommendation(1);
	const refreshing = await listRefresh;
	await expectEmpty('missing');
	assert.equal(await fallback().getAttribute('aria-busy'), 'false');
	assert.equal(await fallback().locator('.post-card--skeleton').count(), 0);
	await fallback().getByRole('heading', { name: '캐시된 추천', exact: true }).waitFor();
	await finish(refreshing, null, 500);
	await finish(recommendation, null, 500);
	await expectEmpty('missing');
	await fallback().getByRole('heading', { name: '캐시된 추천', exact: true }).waitFor();
	assert.equal(await list().getByRole('alert').count(), 0);
});

test('nonempty search and an ordinary empty list do not request recommendations', async () => {
	await page.route('**/api/v1/blog/posts?*', route => ok(route, {
		items: [post(1, '검색된 글')], totalElements: 1, totalPages: 1,
	}));
	await page.goto(`${server.resolvedUrls.local[0]}posts?q=found`);
	await list().getByRole('heading', { name: '검색된 글', exact: true }).waitFor();
	assert.equal(await fallback().count(), 0);
	assert.equal(heldRecommendations.length, 0);
	await page.unroute('**/api/v1/blog/posts?*');
	await page.getByRole('button', { name: '검색 지우기', exact: true }).click();
	await list().getByText('아직 글이 없습니다.', { exact: true }).waitFor();
	assert.equal(await fallback().count(), 0);
	assert.equal(heldRecommendations.length, 0);
});
