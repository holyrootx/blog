import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 운영자가 방명록 답글의 '삭제'를 누르면 확인 줄로 바뀌면서 누른 단추가 사라져 초점이 문서(BODY)로 떨어졌다.
// '취소'로 닫을 때, '지우기'가 보내는 동안 disabled 가 될 때, 실패(503)한 뒤에도 같았다.
// 열면 그 줄의 '취소'로, 닫으면 '삭제'로 돌아오고, 보내는 동안과 실패 뒤에는 '지우기'에 초점이 남아야 한다.
let server, browser, page, errors, writes, deletes, answers, arrivals;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const FAILURE = '답글을 잠시 지우지 못했습니다.';
const QUESTION = '답글을 지울까요?';
const reply = content => ({ nickname: '운영자', content, repliedAt: '2026-10-17T22:00:00' });
const entry = (id, fields = {}) => ({ id, nickname: `손님${id}`, writtenByAdmin: false, content: `방명록 인사 ${id}`,
	secret: false, readable: true, mine: false, edited: false, hiddenByAdmin: false, reportedByMe: false,
	createdAt: '2026-10-17T21:30:00', reply: null, ...fields });
const pageOf = items => ({ items, page: 0, size: 10, totalElements: items.length, totalPages: 1, maxLength: 500 });
const replyRow = id => page.locator(`#guestbook-${id} .guestbook-reply`);
const button = (id, name) => replyRow(id).getByRole('button', { name, exact: true });
const question = id => replyRow(id).getByText(QUESTION, { exact: true });
const nextFrames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
const slot = (list, index) => (list[index] ??= deferred());
// 요청이 끝내 오지 않아도 시험이 멈추지 않고 이유를 남긴다
const arrived = index => Promise.race([slot(arrivals, index).promise, new Promise((resolve, reject) => {
	setTimeout(() => reject(new Error(`답글 삭제 요청 ${index + 1}번째가 오지 않았다`)), 8000).unref();
})]);
const answer = (index, status) => slot(answers, index).resolve(status);
const focused = () => page.evaluate(() => {
	const active = document.activeElement;
	if (!active || active === document.body) {
		return 'BODY';
	}
	const place = active.closest('[id^="guestbook-"]')?.id ?? 'page';
	return `${active.tagName}:${active.textContent.trim()}@${place}${active.closest('.guestbook-reply') ? '/답글' : ''}`;
});
// 기준의 보내는 중 '지우기'(native disabled)는 _post.scss 의 .comment__action:disabled 로 굵기만 600 이 되고
// 색(--accent-dark)·커서·투명도는 평소와 같다. 마우스를 올려도 같다
const look = locator => locator.evaluate(el => {
	const probe = document.createElement('i');
	probe.style.color = 'var(--accent-dark)';
	document.body.append(probe);
	const accentDark = getComputedStyle(probe).color;
	probe.remove();
	const style = getComputedStyle(el);
	return { fontWeight: style.fontWeight, colorIsAccentDark: style.color === accentDark, cursor: style.cursor, opacity: style.opacity };
});

/** 보내는 동안 같은 단추를 다시 눌러도 삭제 요청은 늘지 않는다 */
async function pressAgainWhileSending(target, inputs) {
	const sent = deletes.length;
	for (const input of inputs) {
		if (input === 'click') {
			await target.click({ force: true });
		} else {
			await page.keyboard.press('Enter');
		}
	}
	await nextFrames();
	assert.equal(deletes.length, sent, `보내는 중 다시 누른 ${inputs.join('·')}`);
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
	errors = []; writes = []; deletes = []; answers = []; arrivals = [];
	page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	page.setDefaultTimeout(8000);
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/api/v1/**', async route => {
		const request = route.request();
		const path = new URL(request.url()).pathname;
		if (request.method() === 'DELETE' && path === '/api/v1/admin/blog/guestbook/11/reply') {
			const index = deletes.push(path) - 1;
			slot(arrivals, index).resolve();
			const status = await slot(answers, index).promise;
			return status === 200 ? ok(route) : route.fulfill({ status, json: { success: false, code: 'TEST_UNAVAILABLE', message: FAILURE } });
		}
		if (request.method() !== 'GET') {
			writes.push(`${request.method()} ${path}`);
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
			return ok(route, pageOf([entry(11, { reply: reply('와 주셔서 고마워요') }), entry(22, { reply: reply('또 들러 주세요') })]));
		}
		return ok(route);
	});
	await page.goto(`${server.resolvedUrls.local[0]}guestbook`);
	await replyRow(22).waitFor();
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

test('Enter 로 답글 \'삭제\'를 열면 그 줄의 \'취소\'로, \'취소\'로 닫으면 \'삭제\'로 초점이 간다', async () => {
	await button(11, '삭제').focus();
	await page.keyboard.press('Enter');
	await question(11).waitFor();
	await nextFrames();
	const opened = await focused();

	// 열린 뒤 초점이 어디에 있든 '취소'에서 Enter 로 닫는 경우를 따로 본다
	await button(11, '취소').focus();
	await page.keyboard.press('Enter');
	await button(11, '삭제').waitFor();
	await nextFrames();
	assert.deepEqual({ opened, closed: await focused() }, {
		opened: 'BUTTON:취소@guestbook-11/답글',
		closed: 'BUTTON:삭제@guestbook-11/답글',
	});
	assert.deepEqual({ deletes, writes }, { deletes: [], writes: [] });
});

test('답글 \'삭제\'에서 Enter 를 두 번 눌러도 지우지 않고 확인 줄을 닫는다', async () => {
	await button(11, '삭제').focus();
	await page.keyboard.press('Enter');
	await question(11).waitFor();
	await nextFrames();
	await page.keyboard.press('Enter');
	await nextFrames();
	assert.deepEqual({ asking: await question(11).count(), deletes: deletes.length, focus: await focused() },
		{ asking: 0, deletes: 0, focus: 'BUTTON:삭제@guestbook-11/답글' });
});

test('\'지우기\'는 보내는 동안과 503 뒤에도 초점을 지키고, 모습은 그대로이며, 다시 눌러도 한 번만 보낸다', async () => {
	await button(11, '삭제').click();
	const confirm = replyRow(11).locator('.comment__action--danger');
	await confirm.focus();
	await page.keyboard.press('Enter');
	await arrived(0);
	await nextFrames();
	const pending = await focused();
	await page.mouse.move(0, 0);
	const resting = await look(confirm);
	const box = await confirm.boundingBox();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	const hovered = await look(confirm);
	await page.mouse.move(0, 0);
	const sending = { fontWeight: '600', colorIsAccentDark: true, cursor: 'pointer', opacity: '1' };
	assert.deepEqual({ resting, hovered }, { resting: sending, hovered: sending });
	await pressAgainWhileSending(confirm, ['Enter']);
	answer(0, 503);
	await page.getByRole('alert').getByText(FAILURE, { exact: true }).waitFor();
	await nextFrames();
	assert.deepEqual({ pending, failed: await focused(), asking: await question(11).count() }, {
		pending: 'BUTTON:지우는 중…@guestbook-11/답글',
		failed: 'BUTTON:지우기@guestbook-11/답글',
		asking: 1,
	});

	await page.keyboard.press('Enter');
	await arrived(1);
	await pressAgainWhileSending(confirm, ['click', 'Enter']);
	answer(1, 200);
	await replyRow(11).waitFor({ state: 'detached' });
	assert.deepEqual({ deletes: deletes.length, writes }, { deletes: 2, writes: [] });
});

test('다른 곳에 있던 초점은 답글 확인 줄을 열고 닫아도 옮기지 않는다', async () => {
	await button(22, '삭제').focus();
	const before = await focused();
	// 초점을 옮기지 않고 누른 것(보조기기, 초점을 주지 않는 브라우저의 클릭)으로 열고 닫는다
	await button(11, '삭제').dispatchEvent('click');
	await question(11).waitFor();
	await nextFrames();
	const opened = await focused();
	await button(11, '취소').dispatchEvent('click');
	await button(11, '삭제').waitFor();
	await nextFrames();
	assert.deepEqual({ before, opened, closed: await focused() }, {
		before: 'BUTTON:삭제@guestbook-22/답글',
		opened: 'BUTTON:삭제@guestbook-22/답글',
		closed: 'BUTTON:삭제@guestbook-22/답글',
	});
	assert.deepEqual({ deletes, writes }, { deletes: [], writes: [] });
});
