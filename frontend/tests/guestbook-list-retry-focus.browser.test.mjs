import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 방명록 목록의 '다시 시도'는 누르면 오류 줄과 함께 사라져 초점이 문서(BODY)로 떨어졌다.
// 첫 조회가 실패했을 때도, 목록을 받은 뒤 다른 쪽이 실패했을 때도 같았고, 성공하거나 다시 실패해도 그대로였다.
// 받는 동안은 방명록 영역이, 다시 실패하면 새 '다시 시도'가, 성공하면 방명록 제목이 초점을 이어받아야 한다.
// 다만 알림으로 찾아온 글을 드러낸 성공이면 화면이 그 글에 있으므로 그 글이 초점을 받는다.
// Chrome 은 사라진 단추 자리를 다음 Tab 의 출발점으로 기억하므로 Tab 도착지가 아니라 activeElement 로 판정한다.
let server, browser, page, errors, guestbookGets, answers, arrived, release;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const unavailable = route => route.fulfill({ status: 503, json: { success: false, code: 'TEST_UNAVAILABLE', message: '방명록 시험 오류' } });
const entry = id => ({ id, nickname: `손님${id}`, writtenByAdmin: false, content: `방명록 인사 ${id}`, secret: false,
	readable: true, mine: false, edited: false, hiddenByAdmin: false, reportedByMe: false, createdAt: '2026-10-17T21:30:00', reply: null });
const listOf = (items, totalElements, totalPages, number = 0) => ({ items, page: number, size: 10, totalElements, totalPages,
	maxLength: 500 });
const lists = {
	one: listOf([entry(3), entry(2)], 2, 1),
	fresh: listOf([entry(4), entry(3), entry(2)], 3, 1),
	firstOfTwo: listOf([entry(3), entry(2)], 11, 2),
	secondOfTwo: listOf([entry(1)], 11, 2, 1),
	// 알림의 글(12)이 10개 중 9번째라 라우터가 그 글까지 스크롤하면 제목은 화면 밖에 있다
	tall: listOf([20, 19, 18, 17, 16, 15, 14, 13, 12, 11].map(entry), 10, 1),
};
const nextFrames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
const focused = () => page.evaluate(() => {
	const active = document.activeElement;
	if (!active || active === document.body) {
		return 'BODY';
	}
	if (active.matches('main.guestbook')) {
		return 'MAIN:방명록 영역';
	}
	if (/^guestbook-\d+$/.test(active.id)) {
		return `ENTRY:${active.id}`;
	}
	return `${active.tagName}:${(active.getAttribute('aria-label') || active.textContent).trim().replace(/\s+/g, ' ')}`;
});
const inView = locator => locator.evaluate(element => {
	const box = element.getBoundingClientRect();
	return box.bottom > 0 && box.top < innerHeight;
});
// 라우터는 해시의 글까지 부드럽게 스크롤하므로 scrollY 가 멈춘 뒤에 잰다
async function settleScroll() {
	let last = -1;
	for (let frame = 0; frame < 40; frame += 1) {
		await nextFrames();
		const now = await page.evaluate(() => scrollY);
		if (now === last) {
			return now;
		}
		last = now;
	}
	return last;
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
	errors = []; guestbookGets = 0; answers = []; arrived = Promise.withResolvers(); release = null;
	page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	page.setDefaultTimeout(8000);
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/api/v1/**', async route => {
		const request = route.request();
		const path = new URL(request.url()).pathname;
		if (request.method() !== 'GET') {
			return ok(route);
		}
		// 로그인하지 않은 방문자로 본다. 회원이 바뀌며 목록을 다시 받는 일이 섞이지 않는다
		if (path === '/api/v1/auth/me') {
			return route.fulfill({ status: 401, json: { success: false } });
		}
		if (path === '/api/v1/blog/guestbook') {
			guestbookGets += 1;
			let answer = answers.shift() ?? 'one';
			// 'hold' 는 시험이 release 로 답을 정할 때까지 붙잡는다
			if (answer === 'hold') {
				const decision = Promise.withResolvers();
				release = decision.resolve;
				arrived.resolve();
				answer = await decision.promise;
			}
			return answer === 'fail' ? unavailable(route) : ok(route, lists[answer]);
		}
		return ok(route);
	});
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

async function open(...first) {
	answers = [...first, 'hold'];
	await page.goto(`${server.resolvedUrls.local[0]}guestbook`);
	const region = page.locator('main.guestbook');
	const parts = {
		region,
		retry: region.getByRole('button', { name: '다시 시도', exact: true }),
		signin: region.getByRole('button', { name: '로그인하고 남기기', exact: true }),
		row: id => region.getByText(`방명록 인사 ${id}`, { exact: true }),
	};
	await (first[0] === 'fail' ? parts.retry : parts.row(2)).waitFor();
	return parts;
}

// 목록을 받은 뒤 2쪽으로 옮기다 실패해, 받아 둔 목록 위에 '다시 시도'가 뜬 상태
async function openLaterFailure() {
	const parts = await open('firstOfTwo', 'fail');
	await page.getByRole('navigation', { name: '방명록 페이지' }).getByRole('link', { name: '2', exact: true }).click();
	await parts.retry.waitFor();
	return parts;
}

// 누른 뒤 붙잡힌 조회 동안의 모습. 같은 자리에서 Enter 를 한 번 더 눌러도 요청이 늘지 않아야 한다
async function pressAndHold(button) {
	await button.focus();
	await page.keyboard.press('Enter');
	await arrived.promise;
	await nextFrames();
	const holding = await focused();
	await page.keyboard.press('Enter');
	await nextFrames();
	return holding;
}

const titleRing = region => region.locator('h1.guestbook__title')
	.evaluate(title => (title.matches(':focus-visible') ? getComputedStyle(title).outlineStyle : 'none'));

test("첫 조회가 실패한 뒤 '다시 시도'를 누르면 받는 동안 방명록 영역이, 성공하면 방명록 제목이 초점을 이어받는다", async () => {
	const { region, retry, row } = await open('fail');
	const loading = { focus: await pressAndHold(retry), busy: await region.getAttribute('aria-busy'),
		skeleton: await region.locator('.guestbook__skeleton').count() };
	release('fresh');
	await row(4).waitFor();
	await nextFrames();
	assert.deepEqual({ loading, done: await focused(), ring: await titleRing(region), gets: guestbookGets,
		tabindex: await region.getAttribute('tabindex') }, {
		loading: { focus: 'MAIN:방명록 영역', busy: 'true', skeleton: 1 },
		done: 'H1:방명록', ring: 'solid', gets: 2, tabindex: null,
	});
});

test("첫 조회가 실패한 뒤 '다시 시도'가 다시 실패하면 새 '다시 시도'로 초점이 간다", async () => {
	const { region, retry } = await open('fail');
	const loading = await pressAndHold(retry);
	release('fail');
	await retry.waitFor();
	await nextFrames();
	assert.deepEqual({ loading, failed: await focused(), gets: guestbookGets, tabindex: await region.getAttribute('tabindex') },
		{ loading: 'MAIN:방명록 영역', failed: 'BUTTON:다시 시도', gets: 2, tabindex: null });
});

test("목록을 받은 뒤 다른 쪽이 실패해 누른 '다시 시도'도 받는 동안 영역이, 성공하면 제목이 초점을 이어받는다", async () => {
	const { region, retry, row } = await openLaterFailure();
	const loading = { focus: await pressAndHold(retry), busy: await region.getAttribute('aria-busy'),
		shown: await row(2).count(), refreshing: await region.locator('.guestbook__list--refreshing').count() };
	release('secondOfTwo');
	await row(1).waitFor();
	await nextFrames();
	assert.deepEqual({ loading, done: await focused(), ring: await titleRing(region), gets: guestbookGets,
		tabindex: await region.getAttribute('tabindex') }, {
		loading: { focus: 'MAIN:방명록 영역', busy: 'true', shown: 1, refreshing: 1 },
		done: 'H1:방명록', ring: 'solid', gets: 3, tabindex: null,
	});
});

test("목록을 받은 뒤 다른 쪽이 실패해 누른 '다시 시도'가 다시 실패하면 받아 둔 목록을 둔 채 새 '다시 시도'로 초점이 간다", async () => {
	const { region, retry, row } = await openLaterFailure();
	const loading = await pressAndHold(retry);
	release('fail');
	await retry.waitFor();
	await nextFrames();
	assert.deepEqual({ loading, failed: await focused(), shown: await row(2).count(), gets: guestbookGets,
		tabindex: await region.getAttribute('tabindex') },
	{ loading: 'MAIN:방명록 영역', failed: 'BUTTON:다시 시도', shown: 1, gets: 3, tabindex: null });
});

for (const outcome of ['fresh', 'fail']) {
	test(`받는 동안 사용자가 옮긴 초점은 ${outcome === 'fresh' ? '성공' : '실패'} 뒤에도 그대로 두고 임시 초점 자리를 거둔다`, async () => {
		const { region, retry, signin, row } = await open('fail');
		await pressAndHold(retry);
		await signin.focus();
		await nextFrames();
		const moved = { focus: await focused(), tabindex: await region.getAttribute('tabindex') };
		release(outcome);
		await (outcome === 'fresh' ? row(4) : retry).waitFor();
		await nextFrames();
		assert.deepEqual({ moved, after: await focused() },
			{ moved: { focus: 'BUTTON:로그인하고 남기기', tabindex: null }, after: 'BUTTON:로그인하고 남기기' });
	});
}

test("초점 없이 누른 '다시 시도'는 받는 동안과 성공 뒤에 초점을 옮기지 않는다", async () => {
	const { region, retry, signin, row } = await open('fail');
	// 초점을 옮기지 않고 누른 것(보조기기, 초점을 주지 않는 브라우저의 클릭)으로 다시 받는다
	await signin.focus();
	const before = await focused();
	await retry.dispatchEvent('click');
	await arrived.promise;
	await nextFrames();
	const loading = await focused();
	release('fresh');
	await row(4).waitFor();
	await nextFrames();
	assert.deepEqual({ loading, done: await focused(), tabindex: await region.getAttribute('tabindex') },
		{ loading: before, done: before, tabindex: null });
	assert.notEqual(before, 'BODY');
});

// 알림 링크(?entry=)로 와서 첫 조회가 실패하면, 다시 받기에 성공한 뒤에야 라우터가 대상 글까지 스크롤한다.
// 그때 화면 밖 제목이 초점을 받으면 다음 Tab 한 번에 화면이 맨 위로 뛰어 찾아온 글이 사라진다
async function openEntryFailure(entryId) {
	answers = ['fail', 'hold'];
	await page.goto(`${server.resolvedUrls.local[0]}guestbook?entry=${entryId}`);
	const region = page.locator('main.guestbook');
	const retry = region.getByRole('button', { name: '다시 시도', exact: true });
	await retry.waitFor();
	return { region, retry };
}

test("알림 링크로 와서 첫 조회가 실패한 뒤 '다시 시도'가 대상 글을 드러내면 그 글이 초점을 받고 다음 Tab 에도 화면이 그대로다", async () => {
	const { region, retry } = await openEntryFailure(12);
	const target = page.locator('#guestbook-12');
	const loading = await pressAndHold(retry);
	release('tall');
	await target.waitFor();
	await page.waitForFunction(() => location.hash === '#guestbook-12' && scrollY > 0);
	const scrolled = await settleScroll();
	const done = { focus: await focused(), shown: await inView(target), tabindex: await target.getAttribute('tabindex') };
	await page.keyboard.press('Tab');
	const afterTab = {
		scrollY: await settleScroll(),
		shown: await inView(target),
		// 다음 Tab 은 대상 글 안이나 그 뒤로 이어져야 한다
		insideOrAfter: await target.evaluate(element => element.contains(document.activeElement)
			|| Boolean(element.compareDocumentPosition(document.activeElement) & Node.DOCUMENT_POSITION_FOLLOWING)),
		tabindex: await target.getAttribute('tabindex'),
	};
	assert.deepEqual({ loading, done, afterTab, gets: guestbookGets, region: await region.getAttribute('tabindex') }, {
		loading: 'MAIN:방명록 영역',
		done: { focus: 'ENTRY:guestbook-12', shown: true, tabindex: '-1' },
		afterTab: { scrollY: scrolled, shown: true, insideOrAfter: true, tabindex: null },
		gets: 2, region: null,
	});
});

test("알림 링크의 글이 목록에 없으면 '다시 시도'가 성공한 뒤 초점은 지금처럼 방명록 제목이 받는다", async () => {
	const { region, retry } = await openEntryFailure(99);
	const loading = await pressAndHold(retry);
	release('one');
	await region.getByText('알림의 방명록 글을 찾을 수 없습니다. 지워졌거나 가려진 글일 수 있습니다.', { exact: true }).waitFor();
	await nextFrames();
	assert.deepEqual({ loading, done: await focused(), ring: await titleRing(region), gets: guestbookGets,
		tabindex: await region.getAttribute('tabindex') },
	{ loading: 'MAIN:방명록 영역', done: 'H1:방명록', ring: 'solid', gets: 2, tabindex: null });
});
