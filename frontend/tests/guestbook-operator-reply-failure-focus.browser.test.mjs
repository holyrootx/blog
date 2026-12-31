import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 운영자가 방명록 새 답글의 '답글 등록'을 누르면 보내는 동안 단추가 disabled 가 되어 초점이 문서(BODY)로 떨어졌다.
// 실패(503)한 뒤에도 그 단추에서 Enter 한 번으로 다시 보낼 수 있어야 한다.
let server, browser, page, errors, writes, answers, arrivals;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const FAILURE = '답글을 잠시 남기지 못했습니다.';
const entry = (id, fields = {}) => ({ id, nickname: `손님${id}`, writtenByAdmin: false, content: `방명록 인사 ${id}`,
	secret: false, readable: true, mine: false, edited: false, hiddenByAdmin: false, reportedByMe: false,
	createdAt: '2026-10-17T21:30:00', reply: null, ...fields });
const pageOf = items => ({ items, page: 0, size: 10, totalElements: items.length, totalPages: 1, maxLength: 500 });
const visit = path => page.goto(`${server.resolvedUrls.local[0]}${path}`);
const entryItem = id => page.locator(`#guestbook-${id}`);
const nextFrames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
const slot = (list, index) => (list[index] ??= deferred());
// 요청이 끝내 오지 않아도 시험이 멈추지 않고 이유를 남긴다
const arrived = index => Promise.race([slot(arrivals, index).promise, new Promise((resolve, reject) => {
	setTimeout(() => reject(new Error(`답글 저장 요청 ${index + 1}번째가 오지 않았다`)), 8000).unref();
})]);
const answer = (index, status) => slot(answers, index).resolve(status);
const focused = () => page.evaluate(() => {
	const active = document.activeElement;
	if (!active || active === document.body) {
		return 'BODY';
	}
	return `${active.tagName}:${active.textContent.trim()}@${active.closest('[id^="guestbook-"]')?.id ?? 'page'}`;
});

/** 보내는 동안 같은 단추를 다시 눌러도 저장 요청은 늘지 않는다 */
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
		if (request.method() === 'PUT' && path === '/api/v1/admin/blog/guestbook/11/reply') {
			const index = writes.push(request.postDataJSON()) - 1;
			slot(arrivals, index).resolve();
			const status = await slot(answers, index).promise;
			return status === 200 ? ok(route) : route.fulfill({ status, json: { success: false, code: 'TEST_UNAVAILABLE', message: FAILURE } });
		}
		if (request.method() !== 'GET') {
			return ok(route);
		}
		if (path === '/api/v1/auth/me') {
			return ok(route, { id: 1, nickname: '운영자', role: 'ROLE_ADMIN' });
		}
		if (path.endsWith('/csrf')) {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'test' });
		}
		if (path === '/api/v1/admin/auth/me') {
			return ok(route, { username: 'admin', role: 'ROLE_ADMIN' });
		}
		if (path.endsWith('/notifications/unread-count')) {
			return ok(route, 0);
		}
		if (path === '/api/v1/blog/guestbook') {
			return ok(route, pageOf([entry(11), entry(22)]));
		}
		return ok(route);
	});
	await visit('guestbook');
	await entryItem(22).waitFor();
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

test('답글 등록 keeps focus while sending and after 503, looks as before, and Enter resends once', async () => {
	await entryItem(11).getByRole('button', { name: '답글', exact: true }).focus();
	await page.keyboard.press('Enter');
	const field = entryItem(11).getByRole('textbox');
	await field.waitFor();
	await field.fill('첫 답글');
	const send = entryItem(11).locator('.reply-form button[type="submit"]');
	await send.focus();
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
	await entryItem(11).getByRole('alert').getByText(FAILURE, { exact: true }).waitFor();
	await nextFrames();
	assert.deepEqual({ pending, failed: await focused() }, { pending: 'BUTTON:등록 중@guestbook-11', failed: 'BUTTON:답글 등록@guestbook-11' });
	assert.equal(await field.inputValue(), '첫 답글');

	await page.keyboard.press('Enter');
	await arrived(1);
	await pressAgainWhileSending(send, ['click', 'Enter']);
	answer(1, 200);
	await entryItem(11).locator('.guestbook-reply').getByText('첫 답글', { exact: true }).waitFor();
	assert.deepEqual(writes, [{ content: '첫 답글' }, { content: '첫 답글' }]);
});

test('an empty draft still keeps 답글 등록 natively disabled', async () => {
	await entryItem(11).getByRole('button', { name: '답글', exact: true }).click();
	const send = entryItem(11).locator('.reply-form button[type="submit"]');
	await send.waitFor();
	assert.equal(await send.evaluate(el => el.disabled), true);
	await entryItem(11).getByRole('textbox').fill('   ');
	assert.equal(await send.evaluate(el => el.disabled), true);
	assert.deepEqual(writes, []);
});
