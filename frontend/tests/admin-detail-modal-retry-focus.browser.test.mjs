import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 댓글·방명록 상세 창에서 '다시 시도'로 다시 받는 동안과 그 뒤의 키보드 초점.
// 첫 상세 조회는 실패시키고, 이후 조회는 시험이 응답을 정할 때까지 붙잡아 둔다.
let server, browser, page, errors, detailRequests, heldReplies;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const failure = { status: 503, json: { success: false, code: 'TEST_UNAVAILABLE', message: '상세 조회 시험 오류' } };
const targets = [
	{
		page: 'comments',
		title: '댓글 상세',
		listPath: '/api/v1/admin/blog/comments',
		list: {
			items: [{ id: 7, postId: 1, postTitle: '테스트 글', parentId: null, nickname: '회원7', memberRole: 'USER',
				content: '신고된 댓글 7', createdAt: '2026-10-18T10:00:00', hidden: false, answered: false, reportCount: 1,
				unhandledReportCount: 1, contentPurged: false, postPurged: false, deletedByWriter: false }],
			statusCounts: { all: 1, unanswered: 1, hidden: 0, reported: 1 }, page: 0, size: 20, totalElements: 1, totalPages: 1,
		},
		detail: { id: 7, content: '다시 받은 댓글 상세', nickname: '회원7', postId: 1, postTitle: '테스트 글',
			memberRole: 'USER', reports: [], moderations: [], histories: [] },
		opener: () => page.locator('.admin-comment-row').filter({ hasText: '신고된 댓글 7' }),
	},
	{
		page: 'guestbook',
		title: '방명록 글 상세',
		listPath: '/api/v1/admin/blog/guestbook',
		list: {
			items: [{ id: 7, memberId: 17, nickname: '손님7', writtenByAdmin: false, content: '방명록 인사 7', secret: false,
				edited: false, createdAt: '2026-10-17T21:30:00', deleted: false, hiddenByAdmin: false, contentPurged: false,
				replyContent: null, repliedAt: null, reportCount: 1, unhandledReportCount: 1 }],
			statusCounts: { all: 1, reported: 1, hidden: 0, deleted: 0 }, page: 0, size: 20, totalElements: 1, totalPages: 1,
		},
		detail: { entry: { id: 7, content: '다시 받은 방명록 상세', nickname: '손님7' }, reports: [], moderations: [] },
		opener: () => page.getByRole('button', { name: '손님7 님의 방명록 글 상세 열기', exact: true }),
	},
];
const dialog = target => page.getByRole('dialog', { name: target.title, exact: true });
const retryButton = target => dialog(target).getByRole('button', { name: '다시 시도', exact: true });
const detailText = target => dialog(target).getByText(target.page === 'comments' ? '다시 받은 댓글 상세' : '다시 받은 방명록 상세');

// 붙잡아 둔 다음 상세 조회 하나. 도착하기 전이면 기다린다
const nextHeldReply = () => new Promise((resolve, reject) => {
	const deadline = Date.now() + 6000;
	const check = () => {
		const reply = heldReplies.shift();
		if (reply) {
			resolve(reply);
		} else if (Date.now() > deadline) {
			reject(new Error('상세를 다시 요청하지 않았다'));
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
	const isContent = active.hasAttribute('aria-busy') && Boolean(panel?.contains(active));
	const target = isContent ? 'CONTENT' : (active.getAttribute('aria-label') || active.textContent.trim());
	return { target, inDialog: panel?.contains(active) ?? false };
});

const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

// 목록에서 키보드로 상세를 열고, 창 안에서 실제 Tab 으로만 '다시 시도'에 닿는다
async function openWithKeyboard(target) {
	await target.opener().focus();
	await page.evaluate(() => { window.__opener = document.activeElement; });
	await page.keyboard.press('Enter');
	await retryButton(target).waitFor();
	for (let count = 0; count < 6; count += 1) {
		await page.keyboard.press('Tab');
		if ((await focused()).target === '다시 시도') {
			return;
		}
	}
	assert.fail('Tab 으로 다시 시도 버튼에 닿지 못했다');
}

function useTarget(target) {
	return page.route('**/api/v1/**', async route => {
		const path = new URL(route.request().url()).pathname;
		if (path === '/api/v1/admin/auth/me') {
			return ok(route, { username: 'test', role: 'ROLE_ADMIN' });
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
		if (path === target.listPath) {
			return ok(route, target.list);
		}
		if (path === `${target.listPath}/7`) {
			detailRequests += 1;
			if (detailRequests === 1) {
				return route.fulfill(failure);
			}
			const reply = deferred();
			heldReplies.push(reply);
			return (await reply.promise) === 'success' ? ok(route, target.detail) : route.fulfill(failure);
		}
		return ok(route, null);
	});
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
	errors = []; detailRequests = 0; heldReplies = [];
	page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
	page.setDefaultTimeout(6000);
	page.on('pageerror', error => errors.push(error.message));
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

async function visit(target) {
	await useTarget(target);
	await page.goto(`${server.resolvedUrls.local[0]}admin/${target.page}`);
	await target.opener().waitFor();
}

for (const target of targets) {
	test(`${target.title}: 키보드로 다시 시도하면 기다리는 동안 본문이 초점을 맡고, 다시 실패하면 새 다시 시도 버튼으로 돌아온다`, async () => {
		await visit(target);
		await openWithKeyboard(target);
		await page.keyboard.press('Enter');
		const failedRetry = await nextHeldReply();
		await settle();
		const observed = { held: await focused() };

		failedRetry.resolve('failure');
		await retryButton(target).waitFor();
		await settle();
		observed.failedAgain = await focused();
		assert.deepEqual(observed, {
			held: { target: 'CONTENT', inDialog: true },
			failedAgain: { target: '다시 시도', inDialog: true },
		});
		assert.equal(await dialog(target).locator('[aria-busy]').getAttribute('tabindex'), null, '본문을 떠나면 임시 초점 자리를 거둔다');

		await page.keyboard.press('Enter');
		const recoveredRetry = await nextHeldReply();
		await settle();
		assert.deepEqual(await focused(), { target: 'CONTENT', inDialog: true });
		recoveredRetry.resolve('success');
		await detailText(target).waitFor();
		await settle();
		assert.deepEqual(await focused(), { target: 'CONTENT', inDialog: true }, '결과가 들어온 본문에 초점이 남는다');

		// 창의 Tab 가둠은 그대로다: 컨트롤 밖에서 누른 Tab 은 첫 컨트롤(×)로 간다
		await page.keyboard.press('Tab');
		assert.deepEqual(await focused(), { target: '닫기', inDialog: true });
		assert.equal(await dialog(target).locator('[aria-busy]').getAttribute('tabindex'), null);
		assert.equal(detailRequests, 3);
	});

	for (const outcome of ['failure', 'success']) {
		test(`${target.title}: 기다리는 동안 창 안에서 옮긴 초점은 ${outcome === 'failure' ? '다시 실패' : '성공'} 뒤에도 그대로 둔다`, async () => {
			await visit(target);
			await openWithKeyboard(target);
			await page.keyboard.press('Enter');
			const reply = await nextHeldReply();
			await settle();
			await page.keyboard.press('Tab');
			assert.deepEqual(await focused(), { target: '닫기', inDialog: true });
			await page.evaluate(() => { window.__movedFocus = document.activeElement; });

			reply.resolve(outcome);
			await (outcome === 'failure' ? retryButton(target) : detailText(target)).waitFor();
			await settle();
			assert.equal(await page.evaluate(() => document.activeElement === window.__movedFocus), true);
			assert.equal(detailRequests, 2);
		});
	}

	for (const { closeWith, outcome } of [
		{ closeWith: 'Escape', outcome: 'success' },
		{ closeWith: '×', outcome: 'failure' },
	]) {
		test(`${target.title}: 기다리는 동안 ${closeWith} 로 닫으면 늦게 온 ${outcome === 'success' ? '성공' : '실패'} 응답이 여는 자리의 초점을 건드리지 않는다`, async () => {
			await visit(target);
			await openWithKeyboard(target);
			await page.keyboard.press('Enter');
			const reply = await nextHeldReply();
			await settle();
			if (closeWith === 'Escape') {
				await page.keyboard.press('Escape');
			} else {
				await page.keyboard.press('Tab');
				assert.deepEqual(await focused(), { target: '닫기', inDialog: true });
				await page.keyboard.press('Enter');
			}
			await dialog(target).waitFor({ state: 'detached' });
			await settle();
			assert.equal(await page.evaluate(() => document.activeElement === window.__opener), true, '여는 자리로 돌아온다');

			const delivered = page.waitForResponse(response => new URL(response.url()).pathname === `${target.listPath}/7`
				&& detailRequests === 2);
			reply.resolve(outcome);
			await delivered;
			await settle();
			assert.equal(await page.evaluate(() => document.activeElement === window.__opener), true);
			assert.equal(await dialog(target).count(), 0);
			assert.equal(detailRequests, 2);
		});
	}
}
