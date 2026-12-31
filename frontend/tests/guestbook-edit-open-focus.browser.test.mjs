import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 방명록에서 내 글의 '수정'이나 운영자 답글의 '수정'을 누르면 그 단추가 폼으로 바뀌며 사라져 초점이 문서로 떨어졌다.
// 열린 폼의 입력란이 초점을 받아야 키보드로 바로 고칠 수 있다(공개 댓글 수정 폼과 같다).
let server, browser, page, errors, member, entries, writes;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const entry = (id, fields = {}) => ({ id, nickname: `손님${id}`, writtenByAdmin: false, content: `방명록 인사 ${id}`,
	secret: false, readable: true, mine: false, edited: false, hiddenByAdmin: false, reportedByMe: false,
	createdAt: '2026-10-17T21:30:00', reply: null, ...fields });
const pageOf = items => ({ items, page: 0, size: 10, totalElements: items.length, totalPages: 1, maxLength: 500 });
const visit = path => page.goto(`${server.resolvedUrls.local[0]}${path}`);
const entryItem = id => page.locator(`#guestbook-${id}`);
const settle = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
const focused = () => page.evaluate(() => {
	const active = document.activeElement;
	if (!active || active === document.body) {
		return 'BODY';
	}
	const name = active.getAttribute('aria-label') || active.textContent.trim();
	return `${active.tagName}:${name}@${active.closest('[id^="guestbook-"]')?.id ?? 'page'}`;
});

before(async () => {
	server = await createServer({ root: process.env.TEST_APP_ROOT || fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { host: '127.0.0.1', port: 0 } });
	await server.listen();
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });
beforeEach(async () => {
	errors = []; writes = [];
	member = { id: 7, nickname: '테스터', role: 'ROLE_USER' };
	entries = [entry(3, { nickname: '테스터', mine: true, content: '내가 남긴 인사' }), entry(2), entry(1)];
	page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	page.setDefaultTimeout(8000);
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/api/v1/**', route => {
		const request = route.request();
		const path = new URL(request.url()).pathname;
		if (request.method() !== 'GET') {
			writes.push({ method: request.method(), path, body: request.postDataJSON?.() ?? null });
			if (request.method() === 'POST' && path === '/api/v1/blog/guestbook') {
				entries = [entry(4, { nickname: '테스터', mine: true, content: '새로 남긴 인사' }), ...entries];
			}
			return ok(route);
		}
		if (path === '/api/v1/auth/me') {
			return ok(route, member);
		}
		if (path.endsWith('/csrf')) {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'test' });
		}
		if (path === '/api/v1/admin/auth/me') {
			return member?.role === 'ROLE_ADMIN' ? ok(route, { username: 'admin', role: 'ROLE_ADMIN' }) : route.fulfill({ status: 401, json: { success: false } });
		}
		if (path.endsWith('/notifications/unread-count')) {
			return ok(route, 0);
		}
		if (path === '/api/v1/blog/guestbook') {
			return ok(route, pageOf(entries));
		}
		return ok(route);
	});
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

test('Enter on my entry\'s 수정 puts the caret in that edit field, a list reload keeps the reader\'s focus, and cancel keeps the entry', async () => {
	await visit('guestbook');
	await entryItem(3).getByText('내가 남긴 인사', { exact: true }).waitFor();
	await settle();
	assert.equal(await focused(), 'BODY', '처음 불러올 때는 초점을 옮기지 않는다');

	await entryItem(3).getByRole('button', { name: '수정', exact: true }).focus();
	await page.keyboard.press('Enter');
	const field = entryItem(3).getByRole('textbox', { name: '방명록 고치기', exact: true });
	await field.waitFor();
	await settle();
	assert.equal(await focused(), 'TEXTAREA:방명록 고치기@guestbook-3');
	assert.equal(await field.inputValue(), '내가 남긴 인사');

	// 수정 폼이 열린 채 새 글을 남기면 목록을 다시 받는다. 그때 초점을 수정 입력란으로 끌어오지 않는다
	await page.locator('.comment-form__input').fill('새로 남긴 인사');
	await page.locator('.comment-form').getByRole('button', { name: '등록', exact: true }).click();
	await entryItem(4).waitFor();
	await settle();
	assert.notEqual(await focused(), 'TEXTAREA:방명록 고치기@guestbook-3');
	assert.equal(await field.isVisible(), true);

	await entryItem(3).locator('.comment-edit').getByRole('button', { name: '취소', exact: true }).click();
	await field.waitFor({ state: 'detached' });
	assert.equal(await entryItem(3).getByText('내가 남긴 인사', { exact: true }).count(), 1);
	assert.deepEqual(writes.map(write => `${write.method} ${write.path}`), ['POST /api/v1/blog/guestbook']);
});

test('Enter on an operator reply\'s 수정 puts the caret in the reply edit field with the saved reply', async () => {
	member = { id: 1, nickname: '운영자', role: 'ROLE_ADMIN' };
	entries = [entry(11, { reply: { nickname: '운영자', content: '와 주셔서 고마워요', repliedAt: '2026-10-17T22:00:00' } }), entry(22)];
	await visit('guestbook');
	await entryItem(11).getByText('와 주셔서 고마워요', { exact: true }).waitFor();

	await entryItem(11).locator('.guestbook-reply').getByRole('button', { name: '수정', exact: true }).focus();
	await page.keyboard.press('Enter');
	const field = entryItem(11).getByRole('textbox', { name: '답글 고치기', exact: true });
	await field.waitFor();
	await settle();
	assert.equal(await focused(), 'TEXTAREA:답글 고치기@guestbook-11');
	assert.equal(await field.inputValue(), '와 주셔서 고마워요');

	await entryItem(11).locator('.comment-edit').getByRole('button', { name: '취소', exact: true }).click();
	await field.waitFor({ state: 'detached' });
	assert.equal(await entryItem(11).getByText('와 주셔서 고마워요', { exact: true }).count(), 1);
	assert.deepEqual(writes, []);
});

test('opening a new operator reply keeps focus on the 답글 button as before', async () => {
	member = { id: 1, nickname: '운영자', role: 'ROLE_ADMIN' };
	entries = [entry(11, { reply: { nickname: '운영자', content: '와 주셔서 고마워요', repliedAt: '2026-10-17T22:00:00' } }), entry(22)];
	await visit('guestbook');
	await entryItem(22).waitFor();

	await entryItem(22).getByRole('button', { name: '답글', exact: true }).focus();
	await page.keyboard.press('Enter');
	await entryItem(22).getByRole('button', { name: '답글 등록', exact: true }).waitFor();
	await settle();
	assert.equal(await focused(), 'BUTTON:답글@guestbook-22');
});
