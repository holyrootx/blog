import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 검색창 추천(자동완성)이 실패했을 때와 정말 맞는 글이 없을 때를 구분해 보여 주는지.
// 추천 응답은 검색어마다 정해 두고, 필요한 경우만 시험이 응답 시점을 정한다.
let server, browser, page, errors, suggestRequests, replies;
const FAILURE_NOTICE = '추천 글을 불러오지 못했습니다.';
const EMPTY_NOTICE = '맞는 글이 없습니다.';
const field = () => page.getByRole('combobox', { name: '검색어' });
const dialog = () => page.getByRole('dialog', { name: '검색', exact: true });
const options = () => page.getByRole('option');
const failureNotice = () => dialog().getByRole('status').filter({ hasText: FAILURE_NOTICE });
const emptyNotice = () => dialog().getByText(EMPTY_NOTICE, { exact: true });
const settled = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const isFieldFocused = () => field().evaluate(element => element === document.activeElement);
const navigation = () => page.evaluate(() => ({
	path: document.querySelector('#app').__vue_app__.config.globalProperties.$router.currentRoute.value.fullPath,
	visits: window.searchNavigations,
}));
const unavailable = { status: 503, json: { success: false, code: 'SERVICE_UNAVAILABLE', message: '추천 시험 오류' } };

// 검색어별로 정해 둔 응답. 함수면 시험이 원하는 때에 응답한다
function answer(route, keyword) {
	const reply = replies[keyword];
	if (typeof reply === 'function') {
		return reply(route);
	}
	if (reply === 'fail') {
		return route.fulfill(unavailable);
	}
	return route.fulfill({ json: { success: true, data: reply ?? [] } });
}

// 추천 요청은 검색어를 q 로 보낸다(postApi.js getPostSuggestions)
const isSuggestFor = (response, keyword) => new URL(response.url()).pathname.endsWith('/suggest')
	&& new URL(response.url()).searchParams.get('q') === keyword;

async function typeAndWaitForSuggest(keyword) {
	const answered = page.waitForResponse(response => isSuggestFor(response, keyword));
	await field().fill(keyword);
	await answered;
	await settled();
}

before(async () => {
	server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { host: '127.0.0.1', port: 0 } });
	await server.listen();
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });
beforeEach(async () => {
	errors = []; suggestRequests = []; replies = {};
	page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
	page.setDefaultTimeout(5000);
	page.on('pageerror', error => errors.push(error.message));
	const origin = new URL(server.resolvedUrls.local[0]).origin;
	await page.route('**/*', route => {
		const url = new URL(route.request().url());
		if (url.origin !== origin) {
			return route.abort('blockedbyclient');
		}
		if (url.pathname.endsWith('/suggest')) {
			const keyword = url.searchParams.get('q');
			suggestRequests.push(keyword);
			return answer(route, keyword);
		}
		if (url.pathname.startsWith('/api/v1/')) {
			return route.fulfill({ json: { success: true, data: [] } });
		}
		return route.continue();
	});
	await page.goto(`${server.resolvedUrls.local[0]}tests/fixtures/modal-focus.html`);
	await page.locator('#search-trigger').waitFor();
	await page.evaluate(async () => {
		const router = document.querySelector('#app').__vue_app__.config.globalProperties.$router;
		await router.isReady();
		window.searchNavigations = [];
		router.afterEach(to => window.searchNavigations.push(to.fullPath));
	});
	await page.locator('#search-trigger').click();
	await page.mouse.move(0, 0);
	await field().waitFor();
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

test('추천이 실패하면 빈 결과 대신 실패 안내를 보여 주고, Enter 로 하는 검색은 그대로 된다', async () => {
	replies['스프링'] = 'fail';
	await typeAndWaitForSuggest('스프링');
	assert.deepEqual({
		failureNotice: await failureNotice().count(),
		emptyNotice: await emptyNotice().count(),
	}, { failureNotice: 1, emptyNotice: 0 });
	assert.equal(await options().count(), 0);
	assert.equal(await isFieldFocused(), true, '입력란 초점은 그대로다');
	assert.equal(await dialog().getByRole('button', { name: '“스프링” 전체 결과 보기' }).count(), 1);

	await field().press('Enter');
	await settled();
	const path = `/posts?${new URLSearchParams({ q: '스프링' })}`;
	assert.deepEqual(await navigation(), { path, visits: [path] });
	assert.deepEqual(suggestRequests, ['스프링']);
});

test('정말 맞는 글이 없으면 지금처럼 맞는 글이 없다고 알린다', async () => {
	replies['없는말'] = [];
	await typeAndWaitForSuggest('없는말');
	assert.equal(await emptyNotice().count(), 1);
	assert.equal(await failureNotice().count(), 0);
	assert.equal(await isFieldFocused(), true);
});

test('실패 뒤 다시 입력하면 다시 조회하고 실패 안내가 남지 않는다', async () => {
	replies['스프링'] = 'fail';
	replies['스프링 입문'] = [{ id: 991, title: '스프링 입문', categoryName: '개발' }];
	await typeAndWaitForSuggest('스프링');
	assert.equal(await failureNotice().count(), 1);

	const answered = page.waitForResponse(response => isSuggestFor(response, '스프링 입문'));
	await field().fill('스프링 입문');
	await settled();
	assert.equal(await failureNotice().count(), 0, '다시 치는 순간 앞의 실패 안내를 거둔다');
	await answered;
	await options().first().waitFor();
	assert.equal(await failureNotice().count(), 0);
	assert.equal(await emptyNotice().count(), 0);
	assert.equal(await options().count(), 1);
	assert.equal(await isFieldFocused(), true);
	assert.deepEqual(suggestRequests, ['스프링', '스프링 입문']);
});

test('앞 검색어의 요청이 끊긴 뒤 늦게 실패해도 실패 안내를 띄우지 않는다', { timeout: 15000 }, async () => {
	let releaseOld;
	const oldArrived = new Promise(resolve => {
		replies['스프링'] = route => {
			releaseOld = () => route.fulfill(unavailable).catch(() => {});
			resolve();
		};
	});
	replies['뷰라우터'] = [{ id: 994, title: '현재 뷰라우터 추천', categoryName: '개발' }];
	await field().fill('스프링');
	await oldArrived;
	await typeAndWaitForSuggest('뷰라우터');
	await options().first().waitFor();
	await releaseOld();
	await settled();
	assert.equal(await failureNotice().count(), 0);
	assert.equal(await options().count(), 1);
	assert.deepEqual(suggestRequests, ['스프링', '뷰라우터']);
});
