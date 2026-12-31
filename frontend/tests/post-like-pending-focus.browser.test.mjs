import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 공개 글 '좋아요'를 보내는 동안과 그 뒤의 키보드 초점.
// 좋아요 요청은 시험이 응답을 정할 때까지 붙잡아 둔다. 합성 응답만 쓴다.
let server, browser, page, errors, reactionRequests, heldReactions;
const member = { id: 7, nickname: '로컬 회원', role: 'ROLE_USER' };
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const unavailable = { status: 503, json: { success: false, code: 'TEST_UNAVAILABLE', message: '좋아요 시험 오류' } };
const post = { id: 1, title: '좋아요 초점 시험 글', content: '합성 글 본문', excerpt: '합성 요약', categoryId: 1, categoryName: '검사',
	publishedAt: '2026-11-16T09:00:00', views: 1, likeCount: 3, dislikeCount: 0, likedByMe: false, dislikedByMe: false };
const like = () => page.locator('.post-reactions .ui-button--like');

const focused = () => page.evaluate(() => {
	const active = document.activeElement;
	if (!active || active === document.body) {
		return 'BODY';
	}
	return active.classList.contains('ui-button--like') ? 'LIKE' : `${active.tagName}:${active.textContent.trim()}`;
});

const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

// 붙잡아 둔 다음 좋아요 요청 하나. 도착하기 전이면 기다린다
const nextHeldReaction = () => new Promise((resolve, reject) => {
	const deadline = Date.now() + 6000;
	const check = () => {
		const reply = heldReactions.shift();
		if (reply) {
			resolve(reply);
		} else if (Date.now() > deadline) {
			reject(new Error('좋아요를 요청하지 않았다'));
		} else {
			setTimeout(check, 10);
		}
	};
	check();
});

before(async () => {
	server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { host: '127.0.0.1', port: 0 } });
	await server.listen();
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });
beforeEach(async () => {
	errors = []; reactionRequests = []; heldReactions = [];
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
			return ok(route, member);
		}
		if (path.endsWith('/csrf')) {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'fixture-only' });
		}
		if (path === '/api/v1/blog/posts/1/reaction') {
			reactionRequests.push(request.method());
			const reply = deferred();
			heldReactions.push(reply);
			if ((await reply.promise) === 'success') {
				return ok(route, { likeCount: 4, dislikeCount: 0, likedByMe: true, dislikedByMe: false });
			}
			return route.fulfill(unavailable);
		}
		if (request.method() !== 'GET') {
			// 체류 시간·읽은 위치 같은 다른 쓰기는 이 시험과 상관없다
			return route.abort('blockedbyclient');
		}
		if (path === '/api/v1/blog/posts/1') {
			return ok(route, post);
		}
		if (path.endsWith('/comments')) {
			return ok(route, { total: 0, items: [], hasNext: false, nextCursor: null });
		}
		if (path.endsWith('/related') || path.endsWith('/categories')) {
			return ok(route, []);
		}
		if (path.endsWith('/adjacent')) {
			return ok(route, { previousPost: null, nextPost: null });
		}
		if (path.endsWith('/notifications/unread-count')) {
			return ok(route, 0);
		}
		return ok(route, null);
	});
	await page.goto(`${server.resolvedUrls.local[0]}posts/1`);
	await like().waitFor();
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

test('누른 좋아요는 보내는 동안과 503 뒤에도 초점을 지키고, 다시 눌러도 요청은 하나다', async () => {
	await like().focus();
	await page.keyboard.press('Enter');
	const reply = await nextHeldReaction();
	await settle();
	const pending = await focused();

	// 보내는 중 모습: 기준(disabled)처럼 흐리고 기다림 커서, 마우스를 올리면 테두리 --accent
	const box = await like().boundingBox();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	const look = await like().evaluate(element => {
		const probe = document.createElement('i');
		probe.style.borderColor = 'var(--accent)';
		document.body.append(probe);
		const accent = getComputedStyle(probe).borderTopColor;
		probe.remove();
		const style = getComputedStyle(element);
		return { opacity: style.opacity, cursor: style.cursor, borderIsAccent: style.borderTopColor === accent };
	});
	await page.mouse.move(0, 0);
	assert.deepEqual(look, { opacity: '0.55', cursor: 'wait', borderIsAccent: true });

	// 보내는 동안 다시 눌러도 요청은 하나다
	await page.keyboard.press('Enter');
	await like().click({ force: true });
	await settle();

	reply.resolve('failure');
	await page.locator('.post-reactions__error').getByText('좋아요 시험 오류', { exact: true }).waitFor();
	await settle();
	assert.deepEqual({ pending, failed: await focused() }, { pending: 'LIKE', failed: 'LIKE' });
	assert.equal(await like().getAttribute('aria-pressed'), 'false');
	assert.deepEqual(reactionRequests, ['PUT']);
});

test('좋아요가 성공하면 눌림 표시가 바뀌고 초점은 좋아요에 남는다', async () => {
	await like().focus();
	await page.keyboard.press('Enter');
	const reply = await nextHeldReaction();
	reply.resolve('success');
	await page.waitForFunction(() => document.querySelector('.post-reactions .ui-button--like')?.getAttribute('aria-pressed') === 'true');
	await settle();
	assert.equal(await focused(), 'LIKE');
	assert.equal((await like().locator('strong').textContent()).trim(), '4');
	assert.deepEqual(reactionRequests, ['PUT']);
});
