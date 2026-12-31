import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 댓글 목록의 '다시 시도'는 누르면 오류 줄과 함께 사라지고, '댓글 새로고침'은 받는 동안 disabled 가 되어
// 초점이 문서(BODY)로 떨어졌다. 성공해도, 다시 실패해도 그대로였다.
// 받는 동안은 댓글 영역이, 다시 실패하면 새 '다시 시도'가, 성공하면 댓글 제목이 초점을 이어받아야 한다.
// Chrome 은 사라진 단추 자리를 다음 Tab 의 출발점으로 기억하므로 Tab 도착지가 아니라 activeElement 로 판정한다.
let server, browser, page, errors, commentGets, answers, arrived, release;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const unavailable = route => route.fulfill({ status: 503, json: { success: false, code: 'TEST_UNAVAILABLE', message: '댓글 시험 오류' } });
const comment = id => ({ id, nickname: `회원${id}`, createdAt: '2026-10-15T09:00:00', content: `댓글 본문 ${id}`,
	mine: false, likeCount: 0, dislikeCount: 0, likedByMe: false, dislikedByMe: false, replies: [] });
const lists = {
	list: { total: 2, hasNext: false, items: [comment(41), comment(42)] },
	fresh: { total: 3, hasNext: false, items: [comment(41), comment(42), comment(43)] },
};
const nextFrames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
const focused = () => page.evaluate(() => {
	const active = document.activeElement;
	if (!active || active === document.body) {
		return 'BODY';
	}
	if (active.matches('section.comments')) {
		return 'SECTION:댓글 영역';
	}
	return `${active.tagName}:${(active.getAttribute('aria-label') || active.textContent).trim().replace(/\s+/g, ' ')}`;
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
	errors = []; commentGets = 0; answers = []; arrived = Promise.withResolvers(); release = null;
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
		if (path === '/api/v1/blog/posts/1/comments') {
			commentGets += 1;
			let answer = answers.shift() ?? 'list';
			// 'hold' 는 시험이 release 로 답을 정할 때까지 붙잡는다
			if (answer === 'hold') {
				const decision = Promise.withResolvers();
				release = decision.resolve;
				arrived.resolve();
				answer = await decision.promise;
			}
			return answer === 'fail' ? unavailable(route) : ok(route, lists[answer]);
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
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

async function open(first) {
	answers = [first, 'hold'];
	await page.goto(`${server.resolvedUrls.local[0]}posts/1`);
	const section = page.locator('section.comments');
	const parts = {
		section,
		retry: section.getByRole('button', { name: '다시 시도', exact: true }),
		refresh: section.getByRole('button', { name: '댓글 새로고침', exact: true }),
		signin: section.getByRole('button', { name: '로그인하고 댓글 쓰기', exact: true }),
		row: id => section.getByText(`댓글 본문 ${id}`, { exact: true }),
	};
	await (first === 'fail' ? parts.retry : parts.row(42)).waitFor();
	return parts;
}

// 누른 뒤 붙잡힌 두 번째 조회 동안의 모습. 같은 자리에서 Enter 를 한 번 더 눌러도 요청이 늘지 않아야 한다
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

const titleRing = section => section.locator('#comments-title')
	.evaluate(title => (title.matches(':focus-visible') ? getComputedStyle(title).outlineStyle : 'none'));

test("첫 목록이 실패한 뒤 '다시 시도'를 누르면 받는 동안 댓글 영역이, 성공하면 댓글 제목이 초점을 이어받는다", async () => {
	const { section, retry, row } = await open('fail');
	const loading = { focus: await pressAndHold(retry), busy: await section.getAttribute('aria-busy'),
		skeleton: await section.locator('.comments__initial-skeleton').count() };
	release('fresh');
	await row(43).waitFor();
	await nextFrames();
	assert.deepEqual({ loading, done: await focused(), ring: await titleRing(section), gets: commentGets,
		tabindex: await section.getAttribute('tabindex') }, {
		loading: { focus: 'SECTION:댓글 영역', busy: 'true', skeleton: 1 },
		done: 'H2:댓글', ring: 'solid', gets: 2, tabindex: null,
	});
});

test("첫 목록이 실패한 뒤 '다시 시도'가 다시 실패하면 새 '다시 시도'로 초점이 간다", async () => {
	const { section, retry } = await open('fail');
	const loading = await pressAndHold(retry);
	release('fail');
	await retry.waitFor();
	await nextFrames();
	assert.deepEqual({ loading, failed: await focused(), gets: commentGets, tabindex: await section.getAttribute('tabindex') },
		{ loading: 'SECTION:댓글 영역', failed: 'BUTTON:다시 시도', gets: 2, tabindex: null });
});

test("'댓글 새로고침'을 누르면 받는 동안 댓글 영역이, 성공하면 댓글 제목이 초점을 이어받는다", async () => {
	const { section, refresh, row } = await open('list');
	const loading = { focus: await pressAndHold(refresh), busy: await section.getAttribute('aria-busy'),
		status: await section.getByText('댓글을 새로 불러오는 중…', { exact: true }).count(), shown: await row(42).count() };
	release('fresh');
	await row(43).waitFor();
	await nextFrames();
	assert.deepEqual({ loading, done: await focused(), ring: await titleRing(section), gets: commentGets,
		tabindex: await section.getAttribute('tabindex') }, {
		loading: { focus: 'SECTION:댓글 영역', busy: 'true', status: 1, shown: 1 },
		done: 'H2:댓글', ring: 'solid', gets: 2, tabindex: null,
	});
});

test("'댓글 새로고침'이 실패하면 기존 목록을 둔 채 새 '다시 시도'로 초점이 간다", async () => {
	const { section, refresh, retry, row } = await open('list');
	const loading = await pressAndHold(refresh);
	release('fail');
	await retry.waitFor();
	await nextFrames();
	assert.deepEqual({ loading, failed: await focused(), shown: await row(42).count(), gets: commentGets,
		tabindex: await section.getAttribute('tabindex') },
	{ loading: 'SECTION:댓글 영역', failed: 'BUTTON:다시 시도', shown: 1, gets: 2, tabindex: null });
});

for (const outcome of ['fresh', 'fail']) {
	test(`받는 동안 사용자가 옮긴 초점은 ${outcome === 'fresh' ? '성공' : '실패'} 뒤에도 그대로 두고 임시 초점 자리를 거둔다`, async () => {
		const { section, refresh, retry, signin, row } = await open('list');
		await pressAndHold(refresh);
		await signin.focus();
		await nextFrames();
		const moved = { focus: await focused(), tabindex: await section.getAttribute('tabindex') };
		release(outcome);
		await (outcome === 'fresh' ? row(43) : retry).waitFor();
		await nextFrames();
		assert.deepEqual({ moved, after: await focused() },
			{ moved: { focus: 'BUTTON:로그인하고 댓글 쓰기', tabindex: null }, after: 'BUTTON:로그인하고 댓글 쓰기' });
	});
}

test("초점 없이 누른 '댓글 새로고침'은 받는 동안과 성공 뒤에 초점을 옮기지 않는다", async () => {
	const { section, refresh, signin, row } = await open('list');
	// 초점을 옮기지 않고 누른 것(보조기기, 초점을 주지 않는 브라우저의 클릭)으로 다시 받는다
	await signin.focus();
	const before = await focused();
	await refresh.dispatchEvent('click');
	await arrived.promise;
	await nextFrames();
	const loading = await focused();
	release('fresh');
	await row(43).waitFor();
	await nextFrames();
	assert.deepEqual({ loading, done: await focused(), tabindex: await section.getAttribute('tabindex') },
		{ loading: before, done: before, tabindex: null });
	assert.notEqual(before, 'BODY');
});
