import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 내 댓글·방명록 글의 '삭제'를 누르면 확인 줄로 바뀌면서 누른 단추가 사라져 초점이 문서(BODY)로 떨어졌다.
// '취소'로 닫을 때도 같았다. 열면 그 줄의 '취소'로, 닫으면 '삭제'로 돌아와야 하고,
// 되돌릴 수 없는 일이라 '삭제'에서 Enter 를 한 번 더 눌러도 지워지지 않아야 한다.
let server, browser, page, errors, writes;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const member = { id: 7, nickname: '테스터', role: 'ROLE_USER' };
const comment = (id, fields = {}) => ({ id, nickname: `회원${id}`, createdAt: '2026-10-15T09:00:00', content: `댓글 본문 ${id}`,
	mine: false, likeCount: 0, dislikeCount: 0, likedByMe: false, dislikedByMe: false, replies: [], ...fields });
const entry = (id, fields = {}) => ({ id, nickname: `손님${id}`, writtenByAdmin: false, content: `방명록 인사 ${id}`,
	secret: false, readable: true, mine: false, edited: false, hiddenByAdmin: false, reportedByMe: false,
	createdAt: '2026-10-17T21:30:00', reply: null, ...fields });
const screens = [
	{ name: '공개 댓글', path: 'posts/1', item: 'comment-42', text: '내가 쓴 댓글' },
	{ name: '방명록 내 글', path: 'guestbook', item: 'guestbook-3', text: '내가 남긴 인사' },
];
const nextFrames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
const focused = () => page.evaluate(() => {
	const active = document.activeElement;
	if (!active || active === document.body) {
		return 'BODY';
	}
	const name = active.getAttribute('aria-label') || active.textContent.trim();
	const place = active.closest('[id^="comment-"], [id^="guestbook-"]')?.id ?? 'page';
	return `${active.tagName}:${name}@${place}`;
});
const deletes = () => writes.filter(write => write.method === 'DELETE').length;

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
	page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	page.setDefaultTimeout(8000);
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/api/v1/**', async route => {
		const request = route.request();
		const path = new URL(request.url()).pathname;
		if (request.method() !== 'GET') {
			writes.push({ method: request.method(), path });
			return ok(route);
		}
		if (path === '/api/v1/auth/me') {
			return ok(route, member);
		}
		if (path.endsWith('/csrf')) {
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
		if (path === '/api/v1/blog/guestbook') {
			const items = [entry(3, { nickname: member.nickname, content: '내가 남긴 인사', mine: true }), entry(2)];
			return ok(route, { items, page: 0, size: 10, totalElements: items.length, totalPages: 1, maxLength: 500 });
		}
		return ok(route);
	});
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

async function open(screen) {
	await page.goto(`${server.resolvedUrls.local[0]}${screen.path}`);
	const item = page.locator(`#${screen.item}`);
	await item.getByText(screen.text, { exact: true }).waitFor();
	return {
		item,
		remove: item.getByRole('button', { name: '삭제', exact: true }),
		cancel: item.getByRole('button', { name: '취소', exact: true }),
		question: item.getByText('정말 지울까요?', { exact: true }),
	};
}

for (const screen of screens) {
	test(`${screen.name}: Enter 로 '삭제'를 열면 그 줄의 '취소'로, '취소'로 닫으면 '삭제'로 초점이 간다`, async () => {
		const { remove, cancel, question } = await open(screen);
		await remove.focus();
		await page.keyboard.press('Enter');
		await question.waitFor();
		await nextFrames();
		const opened = await focused();

		// 열린 뒤 초점이 어디에 있든 '취소'에서 Enter 로 닫는 경우를 따로 본다
		await cancel.focus();
		await page.keyboard.press('Enter');
		await remove.waitFor();
		await nextFrames();
		assert.deepEqual({ opened, closed: await focused() }, {
			opened: `BUTTON:취소@${screen.item}`,
			closed: `BUTTON:삭제@${screen.item}`,
		});
		assert.equal(deletes(), 0);
	});

	test(`${screen.name}: '삭제'에서 Enter 를 두 번 눌러도 지우지 않고 확인 줄을 닫는다`, async () => {
		const { remove, question } = await open(screen);
		await remove.focus();
		await page.keyboard.press('Enter');
		await question.waitFor();
		await nextFrames();
		await page.keyboard.press('Enter');
		await nextFrames();
		assert.deepEqual({ asking: await question.count(), deletes: deletes(), focus: await focused() },
			{ asking: 0, deletes: 0, focus: `BUTTON:삭제@${screen.item}` });
	});

	test(`${screen.name}: 다른 곳에 있던 초점은 확인 줄을 열고 닫아도 옮기지 않는다`, async () => {
		const { remove, cancel, question } = await open(screen);
		const elsewhere = page.locator('.comment-form__input').first();
		await elsewhere.focus();
		const before = await focused();
		// 초점을 옮기지 않고 누른 것(보조기기, 초점을 주지 않는 브라우저의 클릭)으로 열고 닫는다
		await remove.dispatchEvent('click');
		await question.waitFor();
		await nextFrames();
		const opened = await focused();
		await cancel.dispatchEvent('click');
		await remove.waitFor();
		await nextFrames();
		assert.deepEqual({ opened, closed: await focused() }, { opened: before, closed: before });
		assert.notEqual(before, 'BODY');
		assert.equal(deletes(), 0);
	});
}
