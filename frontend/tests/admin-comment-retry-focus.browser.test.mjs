import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 댓글 관리 목록에서 '다시 시도'로 다시 받는 동안과 그 뒤의 키보드 초점.
// 첫 조회는 실패시키고, 이후 조회는 시험이 응답을 정할 때까지 붙잡아 둔다.
let server, browser, page, errors, listRequests, heldReplies;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const failure = { status: 503, json: { success: false, code: 'TEST_UNAVAILABLE', message: '댓글 목록 시험 오류' } };
const comments = [
	{ id: 1, postId: 1, postTitle: '테스트 글', parentId: null, nickname: '회원1', memberRole: 'USER',
		content: '다시 받은 댓글', createdAt: '2026-10-18T10:00:00', hidden: false, answered: false, reportCount: 0,
		unhandledReportCount: 0, contentPurged: false, postPurged: false, deletedByWriter: false },
];
const listResult = { items: comments, statusCounts: { all: 1, unanswered: 1, hidden: 0, reported: 0 },
	page: 0, size: 20, totalElements: 1, totalPages: 1 };
const feed = () => page.locator('.admin-comment-feed');
const retryButton = () => feed().getByRole('button', { name: '다시 시도', exact: true });
const searchButton = () => page.getByRole('button', { name: '조회', exact: true });

// 붙잡아 둔 다음 조회 하나. 도착하기 전이면 기다린다
const nextHeldReply = () => new Promise((resolve, reject) => {
	const deadline = Date.now() + 6000;
	const check = () => {
		const reply = heldReplies.shift();
		if (reply) {
			resolve(reply);
		} else if (Date.now() > deadline) {
			reject(new Error('댓글 목록을 다시 요청하지 않았다'));
		} else {
			setTimeout(check, 10);
		}
	};
	check();
});

const focused = () => page.evaluate(() => {
	const active = document.activeElement;
	const list = document.querySelector('.admin-comment-feed');
	if (!active || active === document.body) {
		return { target: 'BODY', inFeed: false };
	}
	const target = active === list ? 'FEED' : (active.getAttribute('aria-label') || active.textContent.trim());
	return { target, inFeed: list?.contains(active) ?? false };
});

const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

// 툴바의 '조회'에서 실제 Tab 으로만 '다시 시도'에 닿는다
async function tabToRetry() {
	await searchButton().focus();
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
	errors = []; listRequests = 0; heldReplies = [];
	page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
	page.setDefaultTimeout(6000);
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/api/v1/**', async route => {
		const path = new URL(route.request().url()).pathname;
		if (path === '/api/v1/admin/auth/me') {
			return ok(route, { username: 'admin', role: 'ROLE_ADMIN' });
		}
		if (path === '/api/v1/auth/me') {
			return ok(route, { id: 1, nickname: '운영자', role: 'ROLE_ADMIN' });
		}
		if (path.endsWith('/csrf')) {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'test' });
		}
		if (path.endsWith('/notifications/unread-count')) {
			return ok(route, 0);
		}
		if (path === '/api/v1/admin/blog/comments') {
			listRequests += 1;
			if (listRequests === 1) {
				return route.fulfill(failure);
			}
			const reply = deferred();
			heldReplies.push(reply);
			return (await reply.promise) === 'success' ? ok(route, listResult) : route.fulfill(failure);
		}
		return ok(route, null);
	});
	await page.goto(`${server.resolvedUrls.local[0]}admin/comments`);
	await retryButton().waitFor();
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

test('키보드로 다시 시도하면 기다리는 동안 목록이 초점을 맡고, 다시 실패하면 새 다시 시도 버튼으로 돌아온다', async () => {
	await tabToRetry();
	await page.keyboard.press('Enter');
	const failedRetry = await nextHeldReply();
	await settle();
	const observed = { held: await focused() };

	failedRetry.resolve('failure');
	await retryButton().waitFor();
	await settle();
	observed.failedAgain = await focused();
	assert.deepEqual(observed, {
		held: { target: 'FEED', inFeed: true },
		failedAgain: { target: '다시 시도', inFeed: true },
	});
	assert.equal(await feed().getAttribute('tabindex'), null, '목록을 떠나면 임시 초점 자리를 거둔다');

	await page.keyboard.press('Enter');
	const recoveredRetry = await nextHeldReply();
	await settle();
	assert.deepEqual(await focused(), { target: 'FEED', inFeed: true });
	recoveredRetry.resolve('success');
	await feed().getByText('다시 받은 댓글').waitFor();
	await settle();
	assert.deepEqual(await focused(), { target: 'FEED', inFeed: true }, '결과가 들어온 목록에 초점이 남는다');

	await page.keyboard.press('Tab');
	const next = await focused();
	assert.equal(next.inFeed, true, 'Tab 은 목록의 첫 댓글로 이어진다');
	assert.notEqual(next.target, 'FEED');
	assert.equal(await feed().getAttribute('tabindex'), null);
	assert.equal(listRequests, 3);
});

for (const outcome of ['failure', 'success']) {
	test(`기다리는 동안 사용자가 조회 버튼으로 옮긴 초점은 ${outcome === 'failure' ? '다시 실패' : '성공'} 뒤에도 그대로 둔다`, async () => {
		await tabToRetry();
		await page.keyboard.press('Enter');
		const reply = await nextHeldReply();
		await settle();
		await page.keyboard.press('Shift+Tab');
		assert.deepEqual(await focused(), { target: '조회', inFeed: false });

		reply.resolve(outcome);
		await (outcome === 'failure' ? retryButton() : feed().getByText('다시 받은 댓글')).waitFor();
		await settle();
		assert.deepEqual(await focused(), { target: '조회', inFeed: false });
		assert.equal(await feed().getAttribute('tabindex'), null);
		assert.equal(listRequests, 2);
	});
}
