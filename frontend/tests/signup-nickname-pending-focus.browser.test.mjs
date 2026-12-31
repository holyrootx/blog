import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 가입·새 계정 닉네임 폼의 제출 단추를 키보드로 눌렀을 때, 보내는 동안과 실패 뒤의 초점.
// 제출 요청은 시험이 답을 정할 때까지 붙잡아 둔다. 합성 응답만 쓴다.
let server, browser, page, pending, actions, heldSubmits, errors;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const unavailable = { status: 503, json: { success: false, code: 'TEST_UNAVAILABLE', message: '가입 시험 오류' } };
const nicknameInput = () => page.getByLabel('닉네임', { exact: true });
const submitButton = () => page.locator('.member-auth__actions button[type="submit"]');
const backButton = () => page.getByRole('button', { name: '뒤로', exact: true });

const focused = () => page.evaluate(() => {
	const active = document.activeElement;
	if (!active || active === document.body) {
		return 'BODY';
	}
	return active.matches('.member-auth__actions button[type="submit"]')
		? 'SUBMIT'
		: `${active.tagName}:${active.textContent.trim()}`;
});

const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

// 붙잡아 둔 다음 제출 요청 하나. 도착하기 전이면 기다린다
const nextHeldSubmit = () => new Promise((resolve, reject) => {
	const deadline = Date.now() + 6000;
	const check = () => {
		const reply = heldSubmits.shift();
		if (reply) {
			resolve(reply);
		} else if (Date.now() > deadline) {
			reject(new Error('가입 요청을 보내지 않았다'));
		} else {
			setTimeout(check, 10);
		}
	};
	check();
});

async function openCallback() {
	await page.goto(`${server.resolvedUrls.local[0]}oauth/callback?result=signup-required`);
}

async function sendBySubmitButton() {
	await submitButton().focus();
	await page.keyboard.press('Enter');
	const reply = await nextHeldSubmit();
	await settle();
	return reply;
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
	pending = { loginState: 'SIGNUP_REQUIRED', suggestedNickname: '제공자 이름' };
	actions = [];
	heldSubmits = [];
	errors = [];
	page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	page.setDefaultTimeout(6000);
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/api/v1/**', async route => {
		const request = route.request();
		const path = new URL(request.url()).pathname;
		if (path.endsWith('/csrf')) {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'fixture-only' });
		}
		if (path === '/api/v1/auth/oauth/pending') {
			return ok(route, pending);
		}
		if (path.startsWith('/api/v1/auth/oauth/') && request.method() === 'POST') {
			actions.push({ action: path.split('/').at(-1), body: request.postDataJSON() });
			const reply = deferred();
			heldSubmits.push(reply);
			if ((await reply.promise) === 'success') {
				return ok(route, { id: 7, nickname: '합성 회원', role: 'ROLE_USER' });
			}
			return route.fulfill(unavailable);
		}
		return ok(route);
	});
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

test("'시작하기' 단추로 보낸 가입은 보내는 동안과 503 뒤에도 초점을 지키고, 다시 눌러도 요청은 하나다", async () => {
	await openCallback();
	await nicknameInput().fill('합성가입');
	const reply = await sendBySubmitButton();
	const pendingFocus = await focused();

	// 보내는 중 모습: 기준(native disabled)처럼 흐리고 기다림 커서. 마우스를 올리면 테두리는 --accent,
	// 바탕은 accent 단추의 hover 색(--accent-dark)으로 바뀌지 않고 --accent-strong 그대로다
	const box = await submitButton().boundingBox();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	const look = await submitButton().evaluate(element => {
		const probe = document.createElement('i');
		document.body.append(probe);
		const resolve = name => {
			probe.style.color = `var(${name})`;
			return getComputedStyle(probe).color;
		};
		const accent = resolve('--accent');
		const accentStrong = resolve('--accent-strong');
		probe.remove();
		const style = getComputedStyle(element);
		return { opacity: style.opacity, cursor: style.cursor, borderIsAccent: style.borderTopColor === accent,
			backgroundIsAccentStrong: style.backgroundColor === accentStrong, label: element.textContent.trim() };
	});
	await page.mouse.move(0, 0);
	assert.deepEqual(look, { opacity: '0.55', cursor: 'wait', borderIsAccent: true, backgroundIsAccentStrong: true,
		label: '처리 중…' });

	// 보내는 동안 다시 눌러도 요청은 하나다
	await page.keyboard.press('Enter');
	await submitButton().click({ force: true });
	await settle();

	reply.resolve('failure');
	await page.locator('.member-auth__error').getByText('가입 시험 오류', { exact: true }).waitFor();
	await settle();
	assert.deepEqual({ pending: pendingFocus, failed: await focused() }, { pending: 'SUBMIT', failed: 'SUBMIT' });
	assert.deepEqual(actions, [{ action: 'signup', body: { nickname: '합성가입' } }]);
	assert.equal(await nicknameInput().inputValue(), '합성가입');
	assert.equal(await submitButton().isEnabled(), true);
});

test("빈 닉네임이면 '시작하기'는 지금처럼 native disabled이고 Enter로도 보내지 않는다", async () => {
	await openCallback();
	await nicknameInput().fill('');
	assert.equal(await submitButton().evaluate(element => element.disabled), true);
	await nicknameInput().press('Enter');
	await settle();
	assert.deepEqual(actions, []);
});

test("'시작하기' 단추로 보낸 가입이 성공하면 지금처럼 블로그로 간다", async () => {
	await openCallback();
	await nicknameInput().fill('합성가입');
	const reply = await sendBySubmitButton();
	reply.resolve('success');
	await page.waitForURL(server.resolvedUrls.local[0]);
	assert.deepEqual(actions, [{ action: 'signup', body: { nickname: '합성가입' } }]);
});

test("'새로 만들기' 폼도 보내는 동안과 503 뒤 초점이 남고, '뒤로'는 지금처럼 보내는 동안 native disabled다", async () => {
	pending = { loginState: 'REACTIVATION_REQUIRED', suggestedNickname: '예전 이름' };
	await openCallback();
	await page.getByRole('heading', { name: '예전에 쓰시던 계정이 있습니다' }).waitFor();
	await page.getByRole('button', { name: /새로 만들기/ }).click();
	await page.getByRole('heading', { name: '새 계정으로 시작합니다' }).waitFor();
	await nicknameInput().fill('새 합성 이름');
	const reply = await sendBySubmitButton();
	const pendingFocus = await focused();
	const backDisabledWhileSending = await backButton().evaluate(element => element.disabled);

	reply.resolve('failure');
	await page.locator('.member-auth__error').getByText('가입 시험 오류', { exact: true }).waitFor();
	await settle();
	assert.deepEqual({ pending: pendingFocus, failed: await focused(), backDisabledWhileSending },
		{ pending: 'SUBMIT', failed: 'SUBMIT', backDisabledWhileSending: true });
	assert.deepEqual(actions, [{ action: 'rejoin', body: { nickname: '새 합성 이름' } }]);
	assert.equal(await backButton().isEnabled(), true);
});
