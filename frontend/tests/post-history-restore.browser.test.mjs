import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 글로 앞뒤 이동해 돌아올 때 본문은 캐시로 바로 그려지지만 댓글은 다시 받는다.
// 댓글을 읽던 자리가 댓글 스켈레톤 높이에 잘리지 않고 같은 댓글로 돌아오는지 본다.
let server, browser, page, errors, commentRequests, holdComments, heldComments, commentWaiters;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const comment = id => ({
	id, nickname: `회원${id}`, createdAt: '2026-10-03T09:00:00', replies: [], deleted: false,
	content: `댓글 ${id}. 앞뒤 이동 뒤에도 읽던 댓글로 돌아오는지 확인하는 두 줄 남짓한 문장입니다.`,
});
const comments = (count = 12) => ({ total: count, items: Array.from({ length: count }, (_, i) => comment(i + 1)), hasNext: false });
const paragraphs = count => Array.from({ length: count }, () => '앞뒤 이동 위치 복원을 재려고 길게 만든 합성 문단입니다.').join('\n\n');

before(async () => {
	server = await createServer({
		root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		cacheDir: 'node_modules/.vite-post-history-restore', plugins: [vue()],
		server: { host: '127.0.0.1', port: 0 },
	});
	await server.listen();
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });
beforeEach(async () => {
	errors = []; commentRequests = []; holdComments = false; heldComments = []; commentWaiters = [];
	page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
	page.setDefaultTimeout(10000);
	page.on('pageerror', error => errors.push(error.message));
	const origin = new URL(server.resolvedUrls.local[0]).origin;
	await page.route('**/*', route => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin !== origin || request.method() !== 'GET') {
			return route.abort('blockedbyclient');
		}
		if (!url.pathname.startsWith('/api/')) {
			return route.continue();
		}
		if (url.pathname === '/api/v1/blog/posts') {
			const items = Array.from({ length: 12 }, (_, offset) => ({
				id: offset + 1, title: `목록 글 ${offset + 1}`, categoryId: 1, categoryName: '기록', views: 1,
				publishedAt: '2026-01-01T12:00:00',
			}));
			return ok(route, { items, totalElements: 12, totalPages: 1 });
		}
		const commentList = /^\/api\/v1\/blog\/posts\/(\d+)\/comments$/.exec(url.pathname);
		if (commentList) {
			commentRequests.push(Number(commentList[1]));
			if (holdComments) {
				heldComments.push(route);
				commentWaiters.shift()?.(route);
				return undefined;
			}
			return ok(route, comments());
		}
		const detail = /^\/api\/v1\/blog\/posts\/(\d+)$/.exec(url.pathname);
		if (detail) {
			const id = Number(detail[1]);
			return ok(route, {
				id, title: `글 ${id}`, categoryId: 1, categoryName: '기록', excerpt: '요약',
				publishedAt: '2026-10-03T09:00:00', views: 1,
				// 2번 글은 1번 글보다 훨씬 길어서, 2번 글 아래쪽에서 1번 글로 돌아오면 브라우저가 위치를 잘라 낸다
				content: paragraphs(id === 2 ? 120 : 40),
			});
		}
		if (url.pathname.endsWith('/auth/me')) {
			return route.fulfill({ status: 401, json: { success: false } });
		}
		if (url.pathname.endsWith('/related') || url.pathname.endsWith('/categories')) {
			return ok(route, []);
		}
		return ok(route, null);
	});
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

const origin = () => new URL(server.resolvedUrls.local[0]).origin;
const article = () => page.locator('article.post-article:not(.post-article--skeleton)').waitFor();
const commentSkeleton = () => page.locator('.comments__initial-skeleton');

function nextHeldComments() {
	if (heldComments.length > 0) {
		return Promise.resolve(heldComments.shift());
	}
	return new Promise(resolve => commentWaiters.push(route => { heldComments.splice(heldComments.indexOf(route), 1); resolve(route); }));
}

/** 스크롤이 여섯 프레임 동안 그대로면 멈춘 것으로 본다 */
const settle = () => page.evaluate(() => new Promise(resolve => {
	let last = scrollY;
	let still = 0;
	const tick = () => {
		still = Math.abs(scrollY - last) < 1 ? still + 1 : 0;
		last = scrollY;
		if (still >= 6) {
			resolve();
		} else {
			requestAnimationFrame(tick);
		}
	};
	requestAnimationFrame(tick);
}));

const snapshot = () => page.evaluate(() => {
	const headerBottom = Math.max(document.querySelector('.blog-header')?.getBoundingClientRect().bottom ?? 0, 0);
	const firstVisible = [...document.querySelectorAll('[id^="comment-"]')]
		.find(element => /^comment-\d+$/.test(element.id) && element.getBoundingClientRect().bottom > headerBottom + 1);
	const eighth = document.getElementById('comment-8')?.getBoundingClientRect().top;
	return {
		path: location.pathname + location.search + location.hash,
		y: Math.round(scrollY),
		maxY: Math.round(document.documentElement.scrollHeight - innerHeight),
		focus: document.activeElement?.tagName ?? null,
		firstVisibleComment: firstVisible?.id ?? null,
		eighthTop: eighth === undefined ? null : Math.round(eighth),
	};
});

async function navigate(path) {
	await page.evaluate(async target => {
		const { default: router } = await import('/src/app/router/index.js');
		await router.push(target);
	}, path);
}

/** 목록에서 1번 글 카드를 눌러 들어와 댓글이 다 그려질 때까지 */
async function openPostFromList() {
	await page.goto(`${origin()}/posts`);
	const card = page.locator('a[href="/posts/1"]').first();
	await card.click();
	await page.waitForURL(`${origin()}/posts/1`);
	await article();
	await page.locator('#comment-8').waitFor();
	await settle();
}

/** 8번 댓글이 머리글 바로 아래에 오도록 읽던 자리를 만든다 */
async function readEighthComment() {
	await page.evaluate(() => {
		const headerBottom = Math.max(document.querySelector('.blog-header')?.getBoundingClientRect().bottom ?? 0, 0);
		const top = document.getElementById('comment-8').getBoundingClientRect().top + scrollY - headerBottom - 32;
		scrollTo({ top, behavior: 'instant' });
	});
	await settle();
	const saved = await snapshot();
	assert.equal(saved.firstVisibleComment, 'comment-7', '읽던 자리의 첫 댓글');
	return saved;
}

/** 댓글을 붙잡아 둔 채 글로 돌아와, 본문은 그려졌고 댓글 스켈레톤이 남은 상태까지 */
async function returnWithHeldComments(move) {
	holdComments = true;
	const held = nextHeldComments();
	await move();
	await page.waitForURL(`${origin()}/posts/1`);
	await article();
	await commentSkeleton().waitFor();
	const route = await held;
	await settle();
	return route;
}

async function assertRestored(saved) {
	await page.locator('#comment-8').waitFor();
	await settle();
	const restored = await snapshot();
	assert.equal(restored.path, '/posts/1');
	assert.ok(Math.abs(restored.y - saved.y) <= 1, `같은 좌표: ${saved.y} → ${restored.y}`);
	assert.ok(Math.abs(restored.eighthTop - saved.eighthTop) <= 1, `같은 댓글 위치: ${saved.eighthTop} → ${restored.eighthTop}`);
	assert.equal(restored.firstVisibleComment, saved.firstVisibleComment);
	assert.equal(restored.focus, 'BODY', '기록 이동은 초점을 옮기지 않는다');
}

for (const width of [1280, 390]) {
	test(`${width}px forward to the post returns to the comment being read after the comments arrive`, async () => {
		await page.setViewportSize({ width, height: 900 });
		await openPostFromList();
		const saved = await readEighthComment();
		await page.goBack();
		await page.waitForURL(`${origin()}/posts`);
		await settle();

		const route = await returnWithHeldComments(() => page.goForward());
		const waiting = await snapshot();
		assert.ok(waiting.y < saved.y, '댓글이 오기 전에는 스켈레톤 높이로 잘린 자리에 먼저 서지 않는다');
		await ok(route, comments());
		await assertRestored(saved);
	});

	test(`${width}px back to the post returns to the comment being read after the comments arrive`, async () => {
		await page.setViewportSize({ width, height: 900 });
		await openPostFromList();
		const saved = await readEighthComment();
		await navigate('/posts');
		await page.waitForURL(`${origin()}/posts`);
		await settle();

		const route = await returnWithHeldComments(() => page.goBack());
		await ok(route, comments());
		await assertRestored(saved);
	});
}

test('a position inside the article is restored at once without waiting for comments', async () => {
	await openPostFromList();
	await page.evaluate(() => scrollTo({ top: 1200, behavior: 'instant' }));
	await settle();
	await page.goBack();
	await page.waitForURL(`${origin()}/posts`);
	await settle();

	const route = await returnWithHeldComments(() => page.goForward());
	assert.equal((await snapshot()).y, 1200, '댓글을 기다리는 동안에도 본문 자리는 그대로 돌아온다');
	await ok(route, comments());
	await page.locator('#comment-8').waitFor();
	await settle();
	assert.equal((await snapshot()).y, 1200);
});

for (const [input, move] of [
	['the wheel', async () => { await page.mouse.move(400, 500); await page.mouse.wheel(0, 320); }],
	['PageDown', () => page.keyboard.press('PageDown')],
]) {
	test(`a reader who scrolls with ${input} before the comments arrive keeps their own position`, async () => {
		await openPostFromList();
		await readEighthComment();
		await page.goBack();
		await page.waitForURL(`${origin()}/posts`);
		await settle();

		const route = await returnWithHeldComments(() => page.goForward());
		const waiting = (await snapshot()).y;
		await move();
		await settle();
		const chosen = (await snapshot()).y;
		assert.ok(chosen > waiting, `사용자가 직접 움직였다: ${waiting} → ${chosen}`);
		await ok(route, comments());
		await page.locator('#comment-8').waitFor();
		await settle();
		assert.equal((await snapshot()).y, chosen, '댓글이 늦게 와도 사용자가 고른 자리를 덮지 않는다');
	});
}

test('a modifier key alone does not cancel the return to the comment being read', async () => {
	await openPostFromList();
	const saved = await readEighthComment();
	await page.goBack();
	await page.waitForURL(`${origin()}/posts`);
	await settle();

	const route = await returnWithHeldComments(() => page.goForward());
	const waiting = await snapshot();
	await page.keyboard.press('Shift');
	await settle();
	assert.equal((await snapshot()).y, waiting.y, 'Shift 만으로는 화면이 움직이지 않는다');
	await ok(route, comments());
	await assertRestored(saved);
});

test('leaving again before the comments arrive leaves no late scroll on the next page', async () => {
	await openPostFromList();
	await readEighthComment();
	await page.goBack();
	await page.waitForURL(`${origin()}/posts`);
	await settle();

	const route = await returnWithHeldComments(() => page.goForward());
	await page.goBack();
	await page.waitForURL(`${origin()}/posts`);
	await page.locator('a[href="/posts/1"]').first().waitFor();
	await settle();
	const list = await snapshot();
	await ok(route, comments());
	await settle();
	const after = await snapshot();
	assert.equal(after.path, '/posts');
	assert.equal(after.y, list.y, '떠난 글의 늦은 댓글이 목록 위치를 옮기지 않는다');
});

for (const [name, respond, visible] of [
	['an empty comment list', route => ok(route, comments(0)), page => page.locator('section.comments[aria-busy="false"]')],
	['a failed comment request', route => route.fulfill({ status: 503, json: { success: false, message: '잠시 실패' } }),
		page => page.getByText('댓글을 불러오지 못했습니다.', { exact: true })],
]) {
	test(`${name} ends the wait and restores as close as the shorter page allows`, async () => {
		await openPostFromList();
		const saved = await readEighthComment();
		await page.goBack();
		await page.waitForURL(`${origin()}/posts`);
		await settle();

		const route = await returnWithHeldComments(() => page.goForward());
		const waiting = await snapshot();
		await respond(route);
		await visible(page).waitFor();
		await settle();
		const restored = await snapshot();
		assert.equal(await commentSkeleton().count(), 0);
		assert.ok(restored.y > waiting.y, `대기가 끝나 복원을 시도했다: ${waiting.y} → ${restored.y}`);
		assert.equal(restored.y, Math.min(saved.y, restored.maxY), '남은 높이 안에서 가장 가까운 자리');
		assert.equal(restored.focus, 'BODY');
	});
}

test('the browser clamping a longer page is not treated as the reader cancelling the return', async () => {
	await openPostFromList();
	const saved = await readEighthComment();
	await navigate('/posts/2');
	await page.waitForURL(`${origin()}/posts/2`);
	await article();
	await page.locator('#comment-8').waitFor();
	await page.evaluate(() => scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
	await settle();
	const longer = await snapshot();

	const route = await returnWithHeldComments(() => page.goBack());
	const clamped = await snapshot();
	assert.ok(clamped.y < longer.y && clamped.y <= clamped.maxY, `짧아진 글에서 위치가 잘렸다: ${longer.y} → ${clamped.y}`);
	await ok(route, comments());
	await assertRestored(saved);
});
