import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 댓글 반응·수정 저장·삭제 확인·신고는 보내는 동안 누른 단추가 disabled 가 되면 초점이 문서(BODY)로 떨어졌다.
// 실패(503)한 뒤에도 그 자리에서 Enter 한 번으로 다시 하거나, 대화상자 안에 머물 수 있어야 한다.
let server, browser, page, errors, writes, answers, arrivals;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const member = { id: 7, nickname: '테스터', role: 'ROLE_USER' };
const comment = (id, fields = {}) => ({ id, nickname: `회원${id}`, createdAt: '2026-10-15T09:00:00', content: `댓글 본문 ${id}`,
	mine: false, likeCount: 0, dislikeCount: 0, likedByMe: false, dislikedByMe: false, replies: [], ...fields });
const WRITES = {
	'PUT /api/v1/blog/comments/41/reaction': { message: '반응을 잠시 저장하지 못했습니다.',
		success: { likeCount: 1, dislikeCount: 0, likedByMe: true, dislikedByMe: false } },
	'PUT /api/v1/blog/comments/42': { message: '댓글을 잠시 고치지 못했습니다.', success: null },
	'DELETE /api/v1/blog/comments/42': { message: '댓글을 잠시 지우지 못했습니다.', success: null },
	'POST /api/v1/blog/comments/41/reports': { message: '신고를 잠시 보내지 못했습니다.', success: null },
};
const visit = path => page.goto(`${server.resolvedUrls.local[0]}${path}`);
const item = id => page.locator(`#comment-${id}`);
const dialog = () => page.getByRole('dialog');
const nextFrames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
const slot = (list, index) => (list[index] ??= deferred());
// 요청이 끝내 오지 않아도 시험이 멈추지 않고 이유를 남긴다
const arrived = index => Promise.race([slot(arrivals, index).promise, new Promise((resolve, reject) => {
	setTimeout(() => reject(new Error(`쓰기 요청 ${index + 1}번째가 오지 않았다`)), 8000).unref();
})]);
const answer = (index, status) => slot(answers, index).resolve(status);
const focused = () => page.evaluate(() => {
	const active = document.activeElement;
	if (!active || active === document.body) {
		return 'BODY';
	}
	const name = active.getAttribute('aria-label') || active.textContent.trim();
	const place = active.closest('[role="dialog"]') ? 'dialog' : active.closest('[id^="comment-"]')?.id ?? 'page';
	return `${active.tagName}:${name}@${place}`;
});
const look = locator => locator.evaluate(el => {
	const style = getComputedStyle(el);
	return { opacity: style.opacity, cursor: style.cursor, fontWeight: style.fontWeight };
});

/** 보내는 동안 같은 단추를 다시 눌러도 쓰기 요청은 늘지 않는다 */
async function pressAgainWhileSending(button, inputs) {
	const sent = writes.length;
	for (const input of inputs) {
		if (input === 'click') {
			await button.click({ force: true });
		} else {
			await page.keyboard.press('Enter');
		}
	}
	await nextFrames();
	assert.equal(writes.length, sent, `보내는 중 다시 누른 ${inputs.join('·')}`);
}

before(async () => {
	server = await createServer({ root: process.env.TEST_APP_ROOT || fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { host: '127.0.0.1', port: 0 } });
	await server.listen();
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });
beforeEach(async () => {
	errors = []; writes = []; answers = []; arrivals = [];
	page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	page.setDefaultTimeout(8000);
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/api/v1/**', async route => {
		const request = route.request();
		const path = new URL(request.url()).pathname;
		const key = `${request.method()} ${path}`;
		if (WRITES[key]) {
			const index = writes.push({ key, body: request.postDataJSON?.() ?? null }) - 1;
			slot(arrivals, index).resolve();
			const status = await slot(answers, index).promise;
			return status === 200
				? ok(route, WRITES[key].success)
				: route.fulfill({ status, json: { success: false, code: 'SERVICE_UNAVAILABLE', message: WRITES[key].message } });
		}
		if (request.method() !== 'GET') {
			return ok(route);
		}
		if (path === '/api/v1/auth/me') {
			return ok(route, member);
		}
		if (path === '/api/v1/auth/csrf') {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'test' });
		}
		if (path.endsWith('/notifications/unread-count')) {
			return ok(route, 0);
		}
		if (path === '/api/v1/blog/posts/1/comments') {
			return ok(route, { total: 2, hasNext: false, items: [
				comment(41),
				comment(42, { nickname: member.nickname, content: '내가 쓴 댓글', mine: true }),
			] });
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
	await item(42).getByText('내가 쓴 댓글', { exact: true }).waitFor();
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

test('reaction: the pressed 좋아요 keeps focus while sending and after 503, so Enter retries once', async () => {
	const like = item(41).getByRole('button', { name: '좋아요', exact: true });
	await like.focus();
	await page.keyboard.press('Enter');
	await arrived(0);
	await nextFrames();
	const pending = await focused();
	assert.deepEqual(await look(like), { opacity: '1', cursor: 'pointer', fontWeight: '600' });
	await pressAgainWhileSending(like, ['Enter']);
	answer(0, 503);
	await page.getByRole('alert').filter({ hasText: WRITES['PUT /api/v1/blog/comments/41/reaction'].message }).first().waitFor();
	await nextFrames();
	assert.deepEqual({ pending, failed: await focused() }, { pending: 'BUTTON:좋아요@comment-41', failed: 'BUTTON:좋아요@comment-41' });
	assert.equal(await like.getAttribute('aria-pressed'), 'false');

	await page.keyboard.press('Enter');
	await arrived(1);
	await pressAgainWhileSending(like, ['click', 'Enter']);
	answer(1, 200);
	await page.waitForFunction(() => document.querySelector('#comment-41 [aria-label="좋아요"]')?.getAttribute('aria-pressed') === 'true');
	assert.equal(await focused(), 'BUTTON:좋아요@comment-41');
	assert.equal(writes.length, 2);
});

test('edit save: the pressed 저장 keeps focus while sending and after 503, and the draft stays', async () => {
	await item(42).getByRole('button', { name: '수정', exact: true }).focus();
	await page.keyboard.press('Enter');
	const field = item(42).getByRole('textbox', { name: '댓글 고치기', exact: true });
	await field.waitFor();
	await field.focus();
	await page.keyboard.press('End');
	await page.keyboard.type(' 고침');
	await page.keyboard.press('Tab');
	await page.keyboard.press('Tab');
	assert.equal(await focused(), 'BUTTON:저장@comment-42');
	const save = item(42).locator('.comment-edit button[type="submit"]');
	await page.keyboard.press('Enter');
	await arrived(0);
	await nextFrames();
	const pending = await focused();
	assert.deepEqual(await look(save), { opacity: '1', cursor: 'pointer', fontWeight: '600' });
	await pressAgainWhileSending(save, ['Enter']);
	answer(0, 503);
	await item(42).getByRole('alert').getByText(WRITES['PUT /api/v1/blog/comments/42'].message, { exact: true }).waitFor();
	await nextFrames();
	assert.deepEqual({ pending, failed: await focused() }, { pending: 'BUTTON:저장 중…@comment-42', failed: 'BUTTON:저장@comment-42' });
	assert.equal(await field.inputValue(), '내가 쓴 댓글 고침');

	await page.keyboard.press('Enter');
	await arrived(1);
	await pressAgainWhileSending(save, ['click', 'Enter']);
	answer(1, 200);
	await item(42).locator('.comment-edit').waitFor({ state: 'detached' });
	await item(42).getByText('내가 쓴 댓글 고침', { exact: true }).waitFor();
	assert.deepEqual(writes.map(write => write.body), [{ content: '내가 쓴 댓글 고침' }, { content: '내가 쓴 댓글 고침' }]);
});

test('delete: 지우기 keeps focus while sending; after 503 the confirm row closes and focus returns to 삭제', async () => {
	await item(42).getByRole('button', { name: '삭제', exact: true }).focus();
	await page.keyboard.press('Enter');
	const confirm = item(42).getByRole('button', { name: '지우기', exact: true });
	await confirm.waitFor();
	await confirm.focus();
	await page.keyboard.press('Enter');
	await arrived(0);
	await nextFrames();
	const pending = await focused();
	const sending = item(42).getByRole('button', { name: '지우는 중…', exact: true });
	assert.deepEqual(await look(sending), { opacity: '1', cursor: 'pointer', fontWeight: '600' });
	await pressAgainWhileSending(sending, ['Enter']);
	answer(0, 503);
	await page.getByRole('alert').filter({ hasText: WRITES['DELETE /api/v1/blog/comments/42'].message }).first().waitFor();
	await confirm.waitFor({ state: 'detached' });
	await nextFrames();
	assert.deepEqual({ pending, failed: await focused() }, { pending: 'BUTTON:지우는 중…@comment-42', failed: 'BUTTON:삭제@comment-42' });
	assert.equal(await item(42).getByText('내가 쓴 댓글', { exact: true }).count(), 1);

	await page.keyboard.press('Enter');
	await confirm.waitFor();
	await confirm.focus();
	await page.keyboard.press('Enter');
	await arrived(1);
	await pressAgainWhileSending(sending, ['click', 'Enter']);
	answer(1, 200);
	await item(42).waitFor({ state: 'detached' });
	assert.equal(writes.length, 2);
});

test('delete: focus the reader moved away while sending is left where it is after 503', async () => {
	await item(42).getByRole('button', { name: '삭제', exact: true }).focus();
	await page.keyboard.press('Enter');
	const confirm = item(42).getByRole('button', { name: '지우기', exact: true });
	await confirm.waitFor();
	await confirm.focus();
	await page.keyboard.press('Enter');
	await arrived(0);
	await item(41).getByRole('button', { name: '좋아요', exact: true }).focus();
	answer(0, 503);
	await confirm.waitFor({ state: 'detached' });
	await nextFrames();
	assert.equal(await focused(), 'BUTTON:좋아요@comment-41');
});

test('report: 신고 keeps focus inside the dialog while sending and after 503, looking as before', async () => {
	await item(41).getByRole('button', { name: '신고', exact: true }).focus();
	await page.keyboard.press('Enter');
	await dialog().waitFor();
	await nextFrames();
	await page.keyboard.press('Space');
	await page.keyboard.press('Tab');
	assert.equal(await focused(), 'BUTTON:신고@dialog');
	const send = dialog().locator('.ui-button--accent');
	await page.keyboard.press('Enter');
	await arrived(0);
	await nextFrames();
	const pending = await focused();
	// 보내는 중 모습: 기준(disabled)처럼 흐리고 기다림 커서, 마우스를 올리면 테두리만 --accent
	const box = await send.boundingBox();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	const hovered = await send.evaluate(el => {
		const probe = document.createElement('i');
		probe.style.borderColor = 'var(--accent)';
		probe.style.backgroundColor = 'var(--accent-strong)';
		document.body.append(probe);
		const expected = { border: getComputedStyle(probe).borderTopColor, background: getComputedStyle(probe).backgroundColor };
		probe.remove();
		const style = getComputedStyle(el);
		return { opacity: style.opacity, cursor: style.cursor,
			borderMatchesAccent: style.borderTopColor === expected.border, backgroundMatchesAccentStrong: style.backgroundColor === expected.background };
	});
	await page.mouse.move(0, 0);
	assert.deepEqual(hovered, { opacity: '0.55', cursor: 'wait', borderMatchesAccent: true, backgroundMatchesAccentStrong: true });
	await pressAgainWhileSending(send, ['Enter']);
	answer(0, 503);
	await dialog().getByRole('alert').getByText(WRITES['POST /api/v1/blog/comments/41/reports'].message, { exact: true }).waitFor();
	await nextFrames();
	assert.deepEqual({ pending, failed: await focused() }, { pending: 'BUTTON:보내는 중…@dialog', failed: 'BUTTON:신고@dialog' });

	await page.keyboard.press('Enter');
	await arrived(1);
	await pressAgainWhileSending(send, ['click', 'Enter']);
	answer(1, 200);
	await dialog().waitFor({ state: 'detached' });
	await page.getByText('신고를 접수했습니다. 확인 뒤 처리하겠습니다.').waitFor();
	assert.deepEqual(writes.map(write => write.body), [{ reason: 'SPAM', detail: null }, { reason: 'SPAM', detail: null }]);
});
