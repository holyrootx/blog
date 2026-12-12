import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

let server, browser, page, errors, requests, rows, detail, notices;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const row = (id, fields = {}) => ({ id, memberId: 10 + id, nickname: `손님${id}`, writtenByAdmin: false,
	content: `방명록 인사 ${id}`, secret: false, edited: false, createdAt: '2026-10-17T21:30:00', deleted: false,
	hiddenByAdmin: false, contentPurged: false, replyContent: null, repliedAt: null, reportCount: 0,
	unhandledReportCount: 0, ...fields });
const lastRequest = (method, pattern) => requests.filter(item => item.method === method && pattern.test(item.path)).at(-1);
const dialog = () => page.getByRole('dialog', { name: '방명록 글 상세' });

before(async () => {
	server = await createServer({ root: process.env.TEST_APP_ROOT || fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { host: '127.0.0.1', port: 0 } });
	await server.listen();
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });
beforeEach(async () => {
	errors = []; requests = [];
	rows = [
		row(3, { secret: true, content: '운영자님께만 드리는 말' }),
		row(2, { reportCount: 2, unhandledReportCount: 2, content: '광고입니다' }),
		row(1, { replyContent: '고마워요', repliedAt: '2026-10-17T22:00:00' }),
	];
	detail = id => ({
		entry: rows.find(item => item.id === id) ?? row(id),
		deletedAt: null,
		retainedUntil: null,
		reports: id === 2 ? [
			{ id: 1, reason: 'SPAM', reasonLabel: '광고·도배', detail: null, reportedAt: '2026-10-17T22:10:00', handled: false,
				reportedContent: '광고입니다 (신고 당시)' },
			{ id: 2, reason: 'OTHER', reasonLabel: '기타', detail: '같은 글 반복', reportedAt: '2026-10-17T22:20:00', handled: false,
				reportedContent: '광고입니다 (신고 당시)' },
		] : [],
	});
	notices = [{ id: 1, type: 'GUESTBOOK_WRITTEN', actorNickname: '손님3', postId: null, postTitle: null, commentId: null,
		guestbookEntryId: 3, preview: '운영자님께만 드리는 말', createdAt: '2026-10-17T21:30:00', unread: true }];
	page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
	page.setDefaultTimeout(8000);
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/api/v1/**', route => {
		const request = route.request();
		const url = new URL(request.url()), path = url.pathname, method = request.method();
		requests.push({ method, path, query: Object.fromEntries(url.searchParams), body: request.postDataJSON?.() ?? null });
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
			return ok(route, notices.filter(item => item.unread).length);
		}
		if (path.endsWith('/notifications')) {
			return ok(route, notices);
		}
		if (path === '/api/v1/admin/blog/guestbook') {
			const status = url.searchParams.get('status');
			const statusRows = {
				REPORTED: rows.filter(item => item.unhandledReportCount > 0),
				HIDDEN: rows.filter(item => item.hiddenByAdmin && !item.deletedByWriter),
				DELETED: rows.filter(item => item.deletedByWriter),
			};
			const items = statusRows[status] ?? rows;
			return ok(route, { items, statusCounts: { all: rows.length, reported: statusRows.REPORTED.length,
				hidden: statusRows.HIDDEN.length, deleted: statusRows.DELETED.length },
			page: 0, size: 20, totalElements: items.length, totalPages: 1 });
		}
		const one = /^\/api\/v1\/admin\/blog\/guestbook\/(\d+)$/.exec(path);
		if (one) {
			return ok(route, detail(Number(one[1])));
		}
		return ok(route, null);
	});
});
afterEach(async (context) => {
	if (page && process.env.QA_SCREENSHOT_DIR) {
		await mkdir(process.env.QA_SCREENSHOT_DIR, { recursive: true });
		await page.screenshot({ path: `${process.env.QA_SCREENSHOT_DIR}/admin-guestbook-${context.name.replace(/[^a-z0-9]+/gi, '-').slice(0, 80)}.png`, fullPage: true });
	}
	await page?.close(); assert.deepEqual(errors, []);
});

const guestbookList = '**/api/v1/admin/blog/guestbook?*';
const listError = '방명록 목록을 불러오지 못했습니다.';
const emptyList = '조건에 맞는 방명록 글이 없습니다.';

function recordListRequests() {
	const queries = [];
	page.on('request', request => {
		const url = new URL(request.url());
		if (url.pathname === '/api/v1/admin/blog/guestbook') {
			queries.push({ method: request.method(), query: Object.fromEntries(url.searchParams) });
		}
	});
	return queries;
}

async function expectUnknownCounts(header, selected) {
	const filters = page.getByRole('group', { name: '상태' });
	assert.equal(await page.locator('.admin-page-header__meta').innerText(), header);
	assert.deepEqual(await filters.getByRole('button').allInnerTexts(), ['전체', '신고', '가림', '지움']);
	assert.equal(await filters.getByRole('button', { name: selected, exact: true }).getAttribute('aria-pressed'), 'true');
	assert.equal(await page.locator('.admin-toolbar__total').count(), 0);
}

function failList(route) {
	return route.fulfill({ status: 503, json: { success: false, code: 'TEST_UNAVAILABLE', message: listError } });
}

test('guestbook counts stay unknown after first failure and during retry until one pending report arrives', { timeout: 20_000 }, async () => {
	rows = [row(2, { reportCount: 1, unhandledReportCount: 1 })];
	const reads = recordListRequests();
	await page.route(guestbookList, failList, { times: 1 });
	await page.goto(`${server.resolvedUrls.local[0]}admin/guestbook`);
	await page.getByText(listError, { exact: true }).waitFor();
	await expectUnknownCounts('건수 확인 불가', '전체');
	assert.equal(await page.getByText(emptyList, { exact: true }).count(), 0);

	const gate = Promise.withResolvers();
	await page.route(guestbookList, async route => {
		await gate.promise;
		await route.fallback();
	}, { times: 1 });
	try {
		const retry = page.getByRole('button', { name: '다시 시도', exact: true });
		await retry.focus();
		await page.keyboard.press('Enter');
		await page.locator('.admin-grid__skeleton').waitFor();
		await expectUnknownCounts('건수 확인 중', '전체');
	} finally {
		gate.resolve();
	}

	await page.getByRole('row').filter({ hasText: '1건 대기' }).waitFor();
	assert.equal(await page.locator('.admin-page-header__meta').innerText(), '전체 1개 · 신고 대기 1개');
	assert.deepEqual(await page.getByRole('group', { name: '상태' }).getByRole('button').allInnerTexts(),
		['전체 1', '신고 1', '가림 0', '지움 0']);
	assert.equal(await page.locator('.admin-toolbar__total').innerText(), '전체 1건');
	assert.equal(await page.getByText(listError, { exact: true }).count(), 0);
	const query = { status: 'ALL', page: '0', size: '20' };
	assert.deepEqual(reads, [{ method: 'GET', query }, { method: 'GET', query }]);
});

test('guestbook counts from a previous search disappear on a new query and a successful empty retry restores zeros', { timeout: 20_000 }, async () => {
	const reads = recordListRequests();
	await page.goto(`${server.resolvedUrls.local[0]}admin/guestbook`);
	const reported = page.getByRole('button', { name: '신고 1', exact: true });
	await reported.waitFor();
	assert.equal(await page.locator('.admin-toolbar__total').innerText(), '전체 3건');
	await reported.focus();
	await page.keyboard.press('Space');
	await page.getByLabel('검색', { exact: true }).fill('없는 글');
	const gate = Promise.withResolvers();
	await page.route(guestbookList, async route => {
		await gate.promise;
		await failList(route);
	}, { times: 1 });
	try {
		await page.getByRole('button', { name: '조회', exact: true }).click();
		await page.locator('.admin-grid__skeleton').waitFor();
		await expectUnknownCounts('건수 확인 중', '신고');
	} finally {
		gate.resolve();
	}
	await page.getByText(listError, { exact: true }).waitFor();
	await expectUnknownCounts('건수 확인 불가', '신고');
	assert.equal(await page.getByText(emptyList, { exact: true }).count(), 0);
	rows = [];
	await page.getByRole('button', { name: '다시 시도', exact: true }).click();
	await page.getByText(emptyList, { exact: true }).waitFor();
	assert.equal(await page.locator('.admin-page-header__meta').innerText(), '전체 0개 · 신고 대기 0개');
	assert.deepEqual(await page.getByRole('group', { name: '상태' }).getByRole('button').allInnerTexts(),
		['전체 0', '신고 0', '가림 0', '지움 0']);
	assert.equal(await page.getByRole('button', { name: '신고 0', exact: true }).getAttribute('aria-pressed'), 'true');
	assert.equal(await page.locator('.admin-toolbar__total').innerText(), '전체 0건');
	assert.equal(await page.getByText(listError, { exact: true }).count(), 0);
	const all = { status: 'ALL', page: '0', size: '20' };
	const filtered = { status: 'REPORTED', keyword: '없는 글', page: '0', size: '20' };
	assert.deepEqual(reads, [{ method: 'GET', query: all }, { method: 'GET', query: filtered }, { method: 'GET', query: filtered }]);
});

test('the list shows secret entries, replies and pending reports without an unanswered count', async () => {
	await page.goto(`${server.resolvedUrls.local[0]}admin/guestbook`);
	await page.getByRole('row').filter({ hasText: '운영자님께만 드리는 말' }).waitFor();

	assert.match(await page.getByRole('row').filter({ hasText: '손님3' }).textContent(), /비밀글/);
	assert.match(await page.getByRole('row').filter({ hasText: '손님1' }).textContent(), /답글 있음/);
	assert.match(await page.getByRole('row').filter({ hasText: '손님2' }).textContent(), /2건 대기/);
	// 답할 의무가 없는 자리라 "미답변" 을 세지 않는다
	assert.doesNotMatch(await page.locator('.admin-guestbook-page').textContent(), /미답변|답글 없음/);

	await page.getByRole('button', { name: /^신고 1$/ }).click();
	await page.getByRole('button', { name: '조회' }).click();
	await page.getByRole('row').filter({ hasText: '손님3' }).waitFor({ state: 'detached' });
	await page.getByRole('row').filter({ hasText: '손님2' }).waitFor();
	assert.equal(lastRequest('GET', /\/admin\/blog\/guestbook$/).query.status, 'REPORTED');
});

test('reports are read in the detail and can be dismissed or hidden', async () => {
	await page.goto(`${server.resolvedUrls.local[0]}admin/guestbook`);
	await page.getByRole('row').filter({ hasText: '광고입니다' }).click();
	await dialog().getByText('신고 2건').waitFor();
	assert.match(await dialog().textContent(), /신고 당시 본문:\s*광고입니다 \(신고 당시\)/);
	assert.doesNotMatch(await dialog().textContent(), /신고자|memberId/);

	await dialog().getByRole('button', { name: '문제 없음' }).click();
	await page.getByText('신고를 문제 없음으로 처리했습니다.').waitFor();
	assert.ok(lastRequest('POST', /\/guestbook\/2\/reports\/dismiss$/));

	await dialog().getByRole('button', { name: '가리기' }).click();
	await page.getByText('방명록 글을 가렸습니다.').waitFor();
	assert.deepEqual(lastRequest('PUT', /\/guestbook\/2\/visibility$/).body, { hidden: true });
});

for (const key of ['Enter', 'Space']) {
	test(`opens the guestbook detail with ${key} and returns focus on Escape`, async () => {
		await page.goto(`${server.resolvedUrls.local[0]}admin/guestbook`);
		const name = '손님3 님의 방명록 글 상세 열기';
		const trigger = page.getByRole('button', { name, exact: true });
		await trigger.waitFor();

		await page.getByRole('button', { name: '조회', exact: true }).focus();
		await page.keyboard.press('Tab');
		assert.equal(await trigger.evaluate(element => element === document.activeElement), true);
		await page.keyboard.press(key);
		await dialog().getByText('운영자님께만 드리는 말').waitFor();
		assert.equal(requests.filter(item => item.method === 'GET' && item.path === '/api/v1/admin/blog/guestbook/3').length, 1);

		await page.keyboard.press('Escape');
		await dialog().waitFor({ state: 'detached' });
		await page.waitForFunction(label => document.activeElement?.getAttribute('aria-label') === label, name);
		assert.equal(await trigger.evaluate(element => element === document.activeElement), true);
	});
}

for (const [scenario, expectedFocus] of [
	['same-entry', 'replacement'],
	['entry-removed', '조회'],
	['list-pending', '조회'],
	['external-focus', '초기화'],
]) {
	test(`reply refresh focus: ${scenario}`, { timeout: 16_000 }, async (context) => {
		await page.goto(`${server.resolvedUrls.local[0]}admin/guestbook`);
		const trigger = page.getByRole('button', { name: '손님3 님의 방명록 글 상세 열기', exact: true });
		const original = await trigger.elementHandle();
		await trigger.focus();
		await page.keyboard.press('Enter');
		await dialog().getByLabel(/답글 달기/).fill('새 답글입니다');

		const listRequest = Promise.withResolvers();
		await page.route('**/api/v1/admin/blog/guestbook?*', route => listRequest.resolve(route));
		await dialog().getByRole('button', { name: '답글 저장' }).click();
		const refreshRoute = await listRequest.promise;
		assert.equal(refreshRoute.request().method(), 'GET');
		assert.deepEqual(lastRequest('PUT', /\/guestbook\/3\/reply$/).body, { content: '새 답글입니다' });
		await page.waitForFunction(element => !element.isConnected, original);

		const refreshed = scenario === 'entry-removed' ? rows.filter(item => item.id !== 3) : rows;
		const releaseList = () => ok(refreshRoute, {
			items: refreshed, statusCounts: { all: refreshed.length, reported: 1, hidden: 0, deleted: 0 },
			page: 0, size: 20, totalElements: refreshed.length, totalPages: 1,
		});
		if (scenario !== 'list-pending') {
			await releaseList();
			await page.getByRole('button', { name: '손님2 님의 방명록 글 상세 열기', exact: true }).waitFor();
			assert.equal(await trigger.count(), scenario === 'entry-removed' ? 0 : 1);
		}
		const footerClose = await dialog().getByRole('button', { name: '닫기', exact: true }).last().elementHandle();
		await page.waitForFunction(element => !element.disabled, footerClose);
		if (scenario === 'external-focus') {
			const dialogElement = await dialog().elementHandle();
			const reset = await page.getByRole('button', { name: '초기화', exact: true }).elementHandle();
			await page.evaluate(({ dialogElement, reset }) => {
				const observer = new MutationObserver(() => {
					if (dialogElement.isConnected) return;
					observer.disconnect();
					reset.focus();
				});
				observer.observe(document.body, { childList: true, subtree: true });
			}, { dialogElement, reset });
		}

		await page.keyboard.press('Escape');
		await dialog().waitFor({ state: 'detached' });
		const focus = await page.evaluate(async () => {
			await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			const element = document.activeElement;
			return { tag: element.tagName, label: element.getAttribute('aria-label'), text: element.textContent.trim() };
		});
		context.diagnostic(`focused ${focus.tag}: ${focus.label || (focus.tag === 'BUTTON' ? focus.text : '')}`);
		assert.equal(focus.tag, 'BUTTON');
		if (expectedFocus === 'replacement') {
			assert.equal(await trigger.evaluate(element => element === document.activeElement), true);
		} else {
			assert.equal(focus.text, expectedFocus);
		}
		if (scenario === 'list-pending') {
			await releaseList();
			await trigger.waitFor();
			assert.equal(await page.getByRole('button', { name: '조회', exact: true })
				.evaluate(element => element === document.activeElement), true);
		}
	});
}

test('the operator replies from the detail', async () => {
	await page.goto(`${server.resolvedUrls.local[0]}admin/guestbook`);
	await page.getByRole('row').filter({ hasText: '운영자님께만 드리는 말' }).click();
	await dialog().getByText('비밀글이라 답글도 쓴 사람과 운영자만 봅니다').waitFor();
	await dialog().getByLabel(/답글 달기/).fill('  잘 받았습니다  ');
	await dialog().getByRole('button', { name: '답글 저장' }).click();
	await page.getByText('답글을 저장했습니다.').waitFor();
	assert.deepEqual(lastRequest('PUT', /\/guestbook\/3\/reply$/).body, { content: '잘 받았습니다' });
});

test('a guestbook notification opens the entry in the admin screen', async () => {
	await page.goto(`${server.resolvedUrls.local[0]}privacy`);
	await page.locator('.notification-bell__trigger').click();
	const item = page.locator('button.notification-bell__item').first();
	await item.waitFor();
	assert.match(await item.textContent(), /손님3 님이 방명록을 남겼습니다/);
	assert.match(await item.textContent(), /방명록/);
	await item.click();

	await page.waitForURL('**/admin/guestbook');
	await dialog().getByText('운영자님께만 드리는 말').waitFor();
});

test('restore is offered only for entries the operator hid', async () => {
	rows = [
		row(9, { content: '운영자가 가린 글', deleted: true, hiddenByAdmin: true }),
		row(8, { content: '쓴 사람이 지운 글', deleted: true, deletedByWriter: true }),
		row(7, { content: '지운 뒤 가린 글', deleted: true, hiddenByAdmin: true, deletedByWriter: true }),
	];
	const retention = { 8: '2027-04-18T10:00:00', 7: '2027-04-18T10:00:00' };
	const baseDetail = detail;
	detail = id => ({ ...baseDetail(id), deletedAt: retention[id] ? '2026-10-18T10:00:00' : null, retainedUntil: retention[id] ?? null });
	await page.goto(`${server.resolvedUrls.local[0]}admin/guestbook`);
	await page.getByRole('button', { name: /^전체 3$/ }).waitFor();
	await page.getByRole('button', { name: /^가림 1$/ }).waitFor();
	await page.getByRole('button', { name: /^지움 2$/ }).waitFor();

	await page.getByRole('row').filter({ hasText: '운영자가 가린 글' }).click();
	await dialog().getByRole('button', { name: '다시 공개' }).waitFor();
	assert.match(await page.getByRole('row').filter({ hasText: '운영자가 가린 글' }).textContent(), /가림/);
	assert.deepEqual(await dialog().locator('.admin-guestbook-detail__meta .admin-badge').allTextContents(), ['가림']);
	await dialog().getByRole('button', { name: '닫기', exact: true }).last().click();

	await page.getByRole('button', { name: /^지움 2$/ }).click();
	await page.getByRole('button', { name: '조회' }).click();
	await page.getByRole('row').filter({ hasText: '운영자가 가린 글' }).waitFor({ state: 'detached' });
	assert.equal(lastRequest('GET', /\/admin\/blog\/guestbook$/).query.status, 'DELETED');

	for (const text of ['지운 뒤 가린 글', '쓴 사람이 지운 글']) {
		assert.match(await page.getByRole('row').filter({ hasText: text }).textContent(), /지움/);
		await page.getByRole('row').filter({ hasText: text }).click();
		await dialog().getByText('되살릴 수 없습니다', { exact: false }).waitFor();
		assert.deepEqual(await dialog().locator('.admin-guestbook-detail__meta .admin-badge').allTextContents(), ['지움']);
		assert.equal(await dialog().getByRole('button', { name: '다시 공개' }).count(), 0);
		assert.equal(await dialog().getByRole('button', { name: '가리기' }).count(), 0);
		await dialog().getByRole('button', { name: '닫기', exact: true }).last().click();
		await dialog().waitFor({ state: 'detached' });
	}
});
