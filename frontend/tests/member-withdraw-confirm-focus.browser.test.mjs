import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 회원 탈퇴 확인 줄을 열고 닫을 때, 보내는 동안, 실패한 뒤의 키보드 초점.
// 탈퇴 요청은 시험이 응답을 정할 때까지 붙잡아 둔다. 실제 탈퇴는 없고 합성 응답만 쓴다.
let server, browser, page, errors, serverMember, withdrawRequests, heldWithdrawals;
const member = { id: 7, nickname: '로컬 회원', role: 'ROLE_USER' };
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const unavailable = { status: 503, json: { success: false, code: 'TEST_UNAVAILABLE', message: '탈퇴 시험 오류' } };
const section = () => page.locator('.member-settings__section--danger');
const openButton = () => section().getByRole('button', { name: '탈퇴하기', exact: true });
const cancelButton = () => section().getByRole('button', { name: '취소', exact: true });
const confirmButton = () => section().locator('.member-settings__danger-button');

const focused = () => page.evaluate(() => {
	const active = document.activeElement;
	if (!active || active === document.body) {
		return 'BODY';
	}
	return `${active.tagName}:${(active.getAttribute('aria-label') || active.textContent).trim()}`;
});

const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

// 붙잡아 둔 다음 탈퇴 요청 하나. 도착하기 전이면 기다린다
const nextHeldWithdrawal = () => new Promise((resolve, reject) => {
	const deadline = Date.now() + 6000;
	const check = () => {
		const reply = heldWithdrawals.shift();
		if (reply) {
			resolve(reply);
		} else if (Date.now() > deadline) {
			reject(new Error('탈퇴를 요청하지 않았다'));
		} else {
			setTimeout(check, 10);
		}
	};
	check();
});

// 확인 줄을 키보드로 열고, '탈퇴'에서 Enter 로 보낸 뒤 붙잡힌 요청을 돌려준다
async function sendWithdrawal() {
	await openButton().focus();
	await page.keyboard.press('Enter');
	await confirmButton().waitFor();
	await confirmButton().focus();
	await page.keyboard.press('Enter');
	return nextHeldWithdrawal();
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
	errors = []; serverMember = { ...member }; withdrawRequests = 0; heldWithdrawals = [];
	page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
	page.setDefaultTimeout(6000);
	page.on('pageerror', error => errors.push(error.message));
	const origin = new URL(server.resolvedUrls.local[0]).origin;
	await page.route('**/*', async route => {
		const request = route.request();
		const url = new URL(request.url());
		const path = url.pathname;
		if (url.origin !== origin) {
			return route.abort('blockedbyclient');
		}
		if (!path.startsWith('/api/')) {
			return route.continue();
		}
		if (path === '/api/v1/auth/me') {
			return ok(route, serverMember);
		}
		if (path === '/api/v1/auth/csrf') {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'fixture-only' });
		}
		if (path === '/api/v1/auth/withdraw' && request.method() === 'POST') {
			withdrawRequests += 1;
			const reply = deferred();
			heldWithdrawals.push(reply);
			if ((await reply.promise) === 'success') {
				serverMember = null;
				return ok(route);
			}
			return route.fulfill(unavailable);
		}
		if (path.endsWith('/recent-posts')) {
			return ok(route, { items: [], page: 0, totalPages: 0, totalElements: 0, size: 10 });
		}
		if (path.endsWith('/comments') || path.endsWith('/topics') || path.endsWith('/home/posts')) {
			return ok(route, []);
		}
		if (path.endsWith('/notifications/unread-count')) {
			return ok(route, 0);
		}
		if (path === '/api/v1/blog/profile') {
			return ok(route, { id: 1, name: '로컬 검사 블로그', intro: '합성 소개', job: '기록' });
		}
		return ok(route, null);
	});
	await page.goto(`${server.resolvedUrls.local[0]}settings`);
	await openButton().waitFor();
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

test('확인 줄을 Enter 로 열면 취소로, 취소하면 탈퇴하기로 초점이 간다', async () => {
	await openButton().focus();
	await page.keyboard.press('Enter');
	await cancelButton().waitFor();
	await settle();
	const observed = { opened: await focused() };

	await cancelButton().focus();
	await page.keyboard.press('Enter');
	await openButton().waitFor();
	await settle();
	observed.cancelled = await focused();
	// 되돌릴 수 없는 동작이라 열 때 '탈퇴'에는 초점을 주지 않는다
	assert.deepEqual(observed, { opened: 'BUTTON:취소', cancelled: 'BUTTON:탈퇴하기' });
	assert.equal(withdrawRequests, 0);
});

test('누른 탈퇴는 보내는 동안 초점을 지키고, 503 으로 확인 줄이 닫히면 탈퇴하기로 돌아온다', async () => {
	const reply = await sendWithdrawal();
	await settle();
	const pending = await focused();

	// 보내는 중 모습: 기준(disabled)처럼 흐리고 기다림 커서, 마우스를 올리면 테두리만 --accent, 배경은 그대로
	const box = await confirmButton().boundingBox();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	const look = await confirmButton().evaluate(element => {
		const probe = document.createElement('i');
		probe.style.borderColor = 'var(--accent)';
		probe.style.backgroundColor = 'var(--accent-dark)';
		document.body.append(probe);
		const expected = { border: getComputedStyle(probe).borderTopColor, background: getComputedStyle(probe).backgroundColor };
		probe.remove();
		const style = getComputedStyle(element);
		return { opacity: style.opacity, cursor: style.cursor, borderIsAccent: style.borderTopColor === expected.border,
			backgroundIsAccentDark: style.backgroundColor === expected.background };
	});
	await page.mouse.move(0, 0);
	assert.deepEqual(look, { opacity: '0.55', cursor: 'wait', borderIsAccent: true, backgroundIsAccentDark: true });

	// 보내는 동안 다시 눌러도 요청은 하나다
	await page.keyboard.press('Enter');
	await confirmButton().click({ force: true });
	await settle();

	reply.resolve('failure');
	await section().getByRole('alert').getByText('탈퇴 시험 오류', { exact: true }).waitFor();
	await settle();
	assert.deepEqual({ pending, failed: await focused() }, { pending: 'BUTTON:처리 중…', failed: 'BUTTON:탈퇴하기' });
	assert.equal(await cancelButton().count(), 0, '실패하면 지금처럼 확인 줄이 닫힌다');
	assert.equal(withdrawRequests, 1);
});

test('보내는 동안 사용자가 옮긴 초점은 503 뒤에도 그대로 둔다', async () => {
	const reply = await sendWithdrawal();
	await settle();
	await page.keyboard.press('Shift+Tab');
	await page.evaluate(() => { window.__movedFocus = document.activeElement; });
	const moved = await focused();
	assert.notEqual(moved, 'BODY');

	reply.resolve('failure');
	await section().getByRole('alert').getByText('탈퇴 시험 오류', { exact: true }).waitFor();
	await settle();
	assert.equal(await page.evaluate(() => document.activeElement === window.__movedFocus), true);
	assert.equal(withdrawRequests, 1);
});

test('탈퇴가 성공하면 지금처럼 대문으로 간다', async () => {
	const reply = await sendWithdrawal();
	reply.resolve('success');
	await page.waitForURL(url => new URL(url).pathname === '/');
	assert.equal(withdrawRequests, 1);
});
