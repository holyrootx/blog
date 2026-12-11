import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 조회 기록 팝업의 표에서 '다시 시도'로 다시 받는 동안과 그 뒤의 키보드 초점.
// 첫 조회는 실패시키고, 이후 조회는 시험이 응답을 정할 때까지 붙잡아 둔다.
let server, browser, page, errors, viewRequests, heldReplies;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const failure = { status: 500, json: { success: false, message: '조회 기록을 불러오지 못했습니다.' } };
const posts = [
	{ id: 1, title: '조회 기록 검증 글', categoryId: 1, categoryName: '개발', status: 'PUBLISHED',
		publishedAt: '2026-10-15T09:00:00', createdAt: '2026-10-15T09:00:00', views: 41 },
];
const viewsResult = { postId: 1, postTitle: '조회 기록 검증 글', totalViews: 41, recordingStartedAt: '2026-10-16T15:00:00Z',
	counts: { all: 1, member: 0, admin: 0, anonymous: 1, bot: 0 },
	items: [{ id: 1, viewerType: 'ANONYMOUS', viewedAt: '2026-10-17T03:30:00Z', memberId: null, nickname: null,
		memberStatus: null, memberStatusName: null }],
	page: 0, size: 20, totalElements: 1, totalPages: 1 };
const opener = () => page.getByRole('button', { name: '조회 기록 검증 글 조회 기록' });
const dialog = () => page.getByRole('dialog', { name: '조회 기록' });
const retryButton = () => dialog().getByRole('button', { name: '다시 시도', exact: true });
const rows = () => dialog().locator('tbody tr').filter({ has: page.locator('time') });

// 붙잡아 둔 다음 조회 하나. 도착하기 전이면 기다린다
const nextHeldReply = () => new Promise((resolve, reject) => {
	const deadline = Date.now() + 6000;
	const check = () => {
		const reply = heldReplies.shift();
		if (reply) {
			resolve(reply);
		} else if (Date.now() > deadline) {
			reject(new Error('조회 기록을 다시 요청하지 않았다'));
		} else {
			setTimeout(check, 10);
		}
	};
	check();
});

const focused = () => page.evaluate(() => {
	const active = document.activeElement;
	const panel = document.querySelector('[role="dialog"]');
	if (!active || active === document.body) {
		return { target: 'BODY', inDialog: false };
	}
	const target = active.tagName === 'TABLE' ? 'TABLE' : (active.getAttribute('aria-label') || active.textContent.trim());
	return { target, inDialog: panel?.contains(active) ?? false };
});

const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

async function openWithKeyboard() {
	await opener().focus();
	await page.keyboard.press('Enter');
	await retryButton().waitFor();
}

// 팝업을 연 자리에서 실제 Tab 으로만 '다시 시도'에 닿는다
async function tabToRetry() {
	for (let count = 0; count < 10; count += 1) {
		await page.keyboard.press('Tab');
		if ((await focused()).target === '다시 시도') {
			return;
		}
	}
	assert.fail('Tab 으로 다시 시도 버튼에 닿지 못했다');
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
	errors = []; viewRequests = 0; heldReplies = [];
	page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
	page.setDefaultTimeout(6000);
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/api/v1/**', async route => {
		const path = new URL(route.request().url()).pathname;
		if (path === '/api/v1/admin/auth/me') {
			return ok(route, { username: 'test', role: 'ROLE_ADMIN' });
		}
		if (path.endsWith('/csrf')) {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'test' });
		}
		if (path.endsWith('/categories')) {
			return ok(route, [{ id: 1, name: '개발', sortOrder: 1 }]);
		}
		if (path === '/api/v1/admin/blog/posts') {
			return ok(route, { items: posts, totalElements: posts.length, totalPages: 1,
				statusCounts: { all: posts.length, published: posts.length }, page: 0, size: 20 });
		}
		if (/^\/api\/v1\/admin\/blog\/posts\/1\/views$/.test(path)) {
			viewRequests += 1;
			if (viewRequests === 1) {
				return route.fulfill(failure);
			}
			const reply = deferred();
			heldReplies.push(reply);
			return (await reply.promise) === 'success' ? ok(route, viewsResult) : route.fulfill(failure);
		}
		return ok(route, null);
	});
	await page.goto(`${server.resolvedUrls.local[0]}admin/posts`);
	await opener().waitFor();
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

test('키보드로 다시 시도하면 기다리는 동안 표가 초점을 맡고, 다시 실패하면 새 다시 시도 버튼으로 돌아온다', async () => {
	await openWithKeyboard();
	await tabToRetry();
	await page.keyboard.press('Enter');
	const firstRetry = await nextHeldReply();
	await settle();
	assert.deepEqual(await focused(), { target: 'TABLE', inDialog: true });

	firstRetry.resolve('failure');
	await page.waitForFunction(() => document.activeElement?.textContent.trim() === '다시 시도');
	assert.deepEqual(await focused(), { target: '다시 시도', inDialog: true });
	assert.equal(await dialog().locator('table').getAttribute('tabindex'), null, '표를 떠나면 임시 초점 자리를 거둔다');

	await page.keyboard.press('Enter');
	const secondRetry = await nextHeldReply();
	await settle();
	assert.deepEqual(await focused(), { target: 'TABLE', inDialog: true });
	secondRetry.resolve('success');
	await rows().first().waitFor();
	await settle();
	assert.deepEqual(await focused(), { target: 'TABLE', inDialog: true }, '결과가 들어온 표에 초점이 남는다');

	await page.keyboard.press('Tab');
	assert.deepEqual(await focused(), { target: '닫기', inDialog: true });
	assert.equal(await dialog().locator('table').getAttribute('tabindex'), null);
	assert.equal(viewRequests, 3);
});

for (const { outcome, tabs, moved, next } of [
	{ outcome: 'failure', tabs: 2, moved: '전체', next: '회원' },
	{ outcome: 'success', tabs: 1, moved: '닫기', next: null },
]) {
	test(`기다리는 동안 사용자가 ${moved}(으)로 옮긴 초점은 ${outcome === 'failure' ? '다시 실패' : '성공'} 뒤에도 그대로 둔다`, async () => {
		await openWithKeyboard();
		await tabToRetry();
		await page.keyboard.press('Enter');
		const reply = await nextHeldReply();
		for (let count = 0; count < tabs; count += 1) {
			await page.keyboard.press('Tab');
		}
		assert.deepEqual(await focused(), { target: moved, inDialog: true });
		await page.evaluate(() => { window.__movedFocus = document.activeElement; });

		reply.resolve(outcome);
		await (outcome === 'failure' ? retryButton() : rows().first()).waitFor();
		await settle();
		assert.equal(await page.evaluate(() => document.activeElement === window.__movedFocus), true);
		if (next) {
			await page.keyboard.press('Tab');
			assert.deepEqual(await focused(), { target: next, inDialog: true });
		}
		assert.equal(viewRequests, 2);
	});
}

test('마우스로 다시 시도해도 결과는 그대로 들어오고 초점이 팝업 밖으로 떨어지지 않는다', async () => {
	await opener().click();
	await retryButton().click();
	const failedRetry = await nextHeldReply();
	failedRetry.resolve('failure');
	await retryButton().waitFor();
	await settle();
	assert.equal((await focused()).inDialog, true);

	await retryButton().click();
	const recoveredRetry = await nextHeldReply();
	recoveredRetry.resolve('success');
	await rows().first().waitFor();
	await settle();
	assert.equal((await focused()).inDialog, true);
	assert.equal(viewRequests, 3);
});

for (const outcome of ['success', 'failure']) {
	test(`기다리는 동안 Escape 로 닫으면 늦게 온 ${outcome === 'success' ? '성공' : '실패'} 응답이 여는 버튼의 초점을 건드리지 않는다`, async () => {
		await openWithKeyboard();
		await tabToRetry();
		await page.keyboard.press('Enter');
		const reply = await nextHeldReply();
		await page.keyboard.press('Escape');
		await dialog().waitFor({ state: 'detached' });
		await settle();
		assert.deepEqual(await focused(), { target: '조회 기록 검증 글 조회 기록', inDialog: false });

		const delivered = page.waitForResponse(response => response.url().includes('/posts/1/views'));
		reply.resolve(outcome);
		await delivered;
		await settle();
		assert.deepEqual(await focused(), { target: '조회 기록 검증 글 조회 기록', inDialog: false });
		assert.equal(await dialog().count(), 0);
		assert.equal(viewRequests, 2);
	});
}
