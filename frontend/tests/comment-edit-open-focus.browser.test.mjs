import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 내 댓글·답글의 '수정'을 누르면 그 단추가 수정 폼으로 바뀌며 사라진다.
// 열린 폼의 입력란이 초점을 받아야 키보드로 바로 고칠 수 있다(답글 폼을 열 때와 같다).
let server, browser, page, errors, edits;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const member = { id: 7, nickname: '테스터', role: 'ROLE_USER' };
const comment = (id, fields = {}) => ({ id, nickname: `회원${id}`, createdAt: '2026-10-15T09:00:00', content: `댓글 본문 ${id}`,
	mine: false, replies: [], ...fields });
const visit = path => page.goto(`${server.resolvedUrls.local[0]}${path}`);
const settle = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
const focused = () => page.evaluate(() => {
	const active = document.activeElement;
	return { tag: active?.tagName ?? null, label: active?.getAttribute('aria-label') ?? null,
		item: active?.closest('[id^="comment-"]')?.id ?? null, value: active?.value ?? null };
});
// 댓글 42의 단추 줄은 그 안에 든 답글 43의 단추 줄보다 앞에 있다
const editButtonOf = id => page.locator(`#comment-${id}`).getByRole('button', { name: '수정', exact: true }).first();

before(async () => {
	server = await createServer({ root: process.env.TEST_APP_ROOT || fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { host: '127.0.0.1', port: 0 } });
	await server.listen();
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });
beforeEach(async () => {
	errors = []; edits = [];
	page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	page.setDefaultTimeout(8000);
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/api/v1/**', route => {
		const request = route.request();
		const path = new URL(request.url()).pathname;
		if (path === '/api/v1/auth/me') {
			return ok(route, member);
		}
		if (path === '/api/v1/auth/csrf') {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'test' });
		}
		if (path.endsWith('/notifications/unread-count')) {
			return ok(route, 0);
		}
		if (path === '/api/v1/blog/posts/1/comments' && request.method() === 'GET') {
			return ok(route, { total: 3, hasNext: false, items: [
				comment(41),
				comment(42, { nickname: member.nickname, content: '내가 쓴 댓글', mine: true,
					replies: [comment(43, { nickname: member.nickname, content: '내가 쓴 답글', mine: true })] }),
			] });
		}
		if (/^\/api\/v1\/blog\/comments\/\d+$/.test(path) && request.method() === 'PUT') {
			edits.push({ path, body: request.postDataJSON() });
			return ok(route);
		}
		if (path === '/api/v1/blog/posts/1') {
			return ok(route, { id: 1, categoryId: 1, categoryName: '개발', title: '테스트 글 1', excerpt: '본문 확인',
				content: '본문입니다.', publishedAt: '2026-10-15T09:00:00', views: 1 });
		}
		if (path.endsWith('/related')) {
			return ok(route, []);
		}
		return ok(route);
	});
	await visit('posts/1');
	await page.locator('#comment-43').getByText('내가 쓴 답글', { exact: true }).waitFor();
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

test('Enter on a comment\'s 수정 puts the caret in that comment\'s edit field and cancel keeps the comment', async () => {
	await settle();
	assert.equal((await focused()).tag, 'BODY', '처음 불러올 때는 초점을 옮기지 않는다');

	await editButtonOf(42).focus();
	await page.keyboard.press('Enter');
	await page.getByRole('textbox', { name: '댓글 고치기', exact: true }).waitFor();
	await settle();
	assert.deepEqual(await focused(), { tag: 'TEXTAREA', label: '댓글 고치기', item: 'comment-42', value: '내가 쓴 댓글' });

	await page.keyboard.type(' 고침');
	assert.equal(await page.getByRole('textbox', { name: '댓글 고치기', exact: true }).inputValue(), '내가 쓴 댓글 고침');
	await page.locator('#comment-42 .comment-edit').getByRole('button', { name: '취소', exact: true }).click();
	await page.locator('#comment-42 .comment-edit').waitFor({ state: 'detached' });
	assert.equal(await page.locator('#comment-42').getByText('내가 쓴 댓글', { exact: true }).count(), 1);
	assert.deepEqual(edits, []);
});

test('Enter on a reply\'s 수정 puts the caret in that reply\'s edit field and saving sends the edited text once', async () => {
	await editButtonOf(43).focus();
	await page.keyboard.press('Enter');
	await page.getByRole('textbox', { name: '답글 고치기', exact: true }).waitFor();
	await settle();
	assert.deepEqual(await focused(), { tag: 'TEXTAREA', label: '답글 고치기', item: 'comment-43', value: '내가 쓴 답글' });

	await page.keyboard.type(' 고침');
	await page.locator('#comment-43 .comment-edit').getByRole('button', { name: '저장', exact: true }).click();
	await page.locator('#comment-43 .comment-edit').waitFor({ state: 'detached' });
	await page.locator('#comment-43').getByText('내가 쓴 답글 고침', { exact: true }).waitFor();
	assert.deepEqual(edits, [{ path: '/api/v1/blog/comments/43', body: { content: '내가 쓴 답글 고침' } }]);
});
