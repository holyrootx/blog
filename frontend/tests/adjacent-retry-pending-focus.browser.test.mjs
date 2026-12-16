import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 글 끝 '이전·다음 글 다시 시도'는 받는 동안 native disabled 가 되어 누른 단추의 초점이 문서(BODY)로 떨어졌다.
// 다시 실패(503)해도 BODY 라, 키보드로는 단추를 다시 찾아야 했다.
// 받는 동안과 실패 뒤에도 단추에 초점이 남고, 그사이 다시 눌러도 요청은 시도마다 한 번이어야 한다.
// 성공하면 블록이 사라지는 동작은 따로 정할 일이라 바꾸지 않고, 그때 초점 값만 남긴다.
let server, browser, origin;
const apiBase = '/api/v1/blog/posts';
const body = `${apiBase}/1`;
const adjacent = `${body}/adjacent`;
const RETRY = '이전·다음 글 다시 시도';
const post = id => ({
	id, categoryId: id + 10, categoryName: '검증', title: `검증 글 ${id}`, excerpt: '요약',
	content: `글 ${id} 본문`, publishedAt: '2026-12-01T12:00:00', views: 1,
});
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const fail = route => route.fulfill({ status: 503, json: { success: false, message: '합성 오류' } });
const retry = page => page.getByRole('button', { name: RETRY, exact: true });
const failure = page => page.getByRole('alert').filter({ hasText: '이전·다음 글을 불러오지 못했습니다.' });
const adjacentNav = page => page.getByRole('navigation', { name: '이전 글, 다음 글', exact: true });
const focused = page => page.evaluate(() => {
	const active = document.activeElement;
	return !active || active === document.body ? 'BODY' : `${active.tagName}:${active.textContent.trim()}`;
});
const state = page => retry(page).evaluate(button => ({
	ariaDisabled: button.getAttribute('aria-disabled'),
	disabled: button.disabled,
	busy: button.parentElement.getAttribute('aria-busy'),
}));
// 기준의 받는 중 단추는 .ui-button:disabled 로 흐리고 기다림 커서이며, 마우스를 올리면 .ui-button:hover 테두리만 걸린다.
// aria-disabled 에는 :hover:not(:disabled) 같은 규칙도 걸리므로 테두리·배경·글자색을 모두 토큰 이름으로 비교한다
const look = locator => locator.evaluate(button => {
	const named = {};
	for (const token of ['--accent', '--line', '--surface', '--text-muted']) {
		const probe = document.createElement('i');
		probe.style.color = `var(${token})`;
		document.body.append(probe);
		named[getComputedStyle(probe).color] ??= token.slice(2);
		probe.remove();
	}
	const style = getComputedStyle(button);
	const name = color => named[color] ?? color;
	return {
		opacity: style.opacity,
		cursor: style.cursor,
		border: name(style.borderTopColor),
		background: name(style.backgroundColor),
		color: name(style.color),
	};
});

before(async () => {
	server = await createServer({ root: process.env.TEST_APP_ROOT || fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { host: '127.0.0.1', port: 0 } });
	await server.listen();
	origin = new URL(server.resolvedUrls.local[0]).origin;
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });

// 첫 이웃 글 요청을 503 으로 돌려 '다시 시도' 블록을 띄운 화면. 같은 곳의 GET 이 아닌 요청은 모두 막는다
async function failedAdjacent(t) {
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
	const page = await context.newPage();
	page.setDefaultTimeout(5000);
	const reads = [], errors = [], handlers = new Map();
	const hold = path => {
		assert.equal(handlers.has(path), false);
		const gate = Promise.withResolvers();
		handlers.set(path, gate);
		return async () => {
			let timer;
			try {
				return await Promise.race([gate.promise, new Promise((_, reject) => {
					timer = setTimeout(() => reject(new Error(`HTTP handler not reached: ${path}`)), 5000);
				})]);
			} finally {
				clearTimeout(timer);
			}
		};
	};
	page.on('pageerror', error => errors.push(error.message));
	t.after(async () => { await context.close(); assert.deepEqual(errors, []); });
	await context.route('**/*', route => {
		const request = route.request();
		const { origin: source, pathname: path } = new URL(request.url());
		if (source !== origin || request.method() !== 'GET') {
			return route.abort('blockedbyclient');
		}
		if (!path.startsWith('/api/')) {
			return route.continue();
		}
		reads.push(path);
		const held = handlers.get(path);
		if (held) {
			handlers.delete(path);
			held.resolve(route);
			return;
		}
		if (path === body) {
			return ok(route, post(1));
		}
		if (path === `${body}/related`) {
			return ok(route, []);
		}
		if (path === `${body}/comments`) {
			return ok(route, { total: 0, items: [] });
		}
		return ok(route);
	});
	const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
	const finish = async (route, data, status = 200) => {
		const response = page.waitForResponse(found => found.request() === route.request());
		await (status === 503 ? fail(route) : ok(route, data));
		await (await response).finished();
		await settle();
	};
	const initial = hold(adjacent);
	await page.goto(`${origin}/posts/1`);
	await page.getByRole('heading', { name: post(1).title, level: 1, exact: true }).waitFor();
	await finish(await initial(), null, 503);
	await failure(page).waitFor();
	return { page, reads, hold, finish, settle, adjacentReads: () => reads.filter(path => path === adjacent).length };
}

test('받는 동안과 503 뒤에도 초점이 단추에 남고, 그 자리 Enter 로 다시 시도하며, 시도마다 한 번만 받는다', async t => {
	const { page, reads, hold, finish, settle, adjacentReads } = await failedAdjacent(t);
	await retry(page).focus();
	const first = hold(adjacent);
	await page.keyboard.press('Enter');
	const held = await first();
	await settle();
	const pending = { focus: await focused(page), ...await state(page) };
	// 받는 동안 같은 단추를 Enter 와 강제 클릭으로 다시 눌러도 요청은 늘지 않는다
	await page.keyboard.press('Enter');
	await retry(page).click({ force: true });
	await settle();
	const readsWhilePending = adjacentReads();
	await finish(held, null, 503);
	await failure(page).waitFor();
	const failed = { focus: await focused(page), ...await state(page) };

	const kept = `BUTTON:${RETRY}`;
	assert.deepEqual({ pending: pending.focus, failed: failed.focus }, { pending: kept, failed: kept });
	assert.deepEqual({ pending, readsWhilePending, failed }, {
		pending: { focus: `BUTTON:${RETRY}`, ariaDisabled: 'true', disabled: false, busy: 'true' },
		readsWhilePending: 2,
		failed: { focus: `BUTTON:${RETRY}`, ariaDisabled: 'false', disabled: false, busy: 'false' },
	});

	// 남은 초점에서 Enter 한 번으로 다시 시도한다. 성공하면 블록이 사라지는 것은 기준 그대로다
	const second = hold(adjacent);
	await page.keyboard.press('Enter');
	await finish(await second(), { previousPost: null, nextPost: post(2) });
	await adjacentNav(page).waitFor();
	t.diagnostic(`성공 뒤 초점(블록이 사라짐, 이번 범위 밖): ${await focused(page)}`);
	assert.deepEqual({ block: await retry(page).count(), alert: await failure(page).count(), adjacent: adjacentReads(),
		post: reads.filter(path => path === body).length }, { block: 0, alert: 0, adjacent: 3, post: 1 });
});

test('받는 동안 모습은 기준과 같다: 흐리고 기다림 커서이며, 마우스를 올리면 강조 테두리가 걸린다', async t => {
	const { page, hold, finish, settle } = await failedAdjacent(t);
	const first = hold(adjacent);
	await retry(page).click();
	const held = await first();
	await page.mouse.move(0, 0);
	await settle();
	const resting = await look(retry(page));
	const box = await retry(page).boundingBox();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	const hovered = await look(retry(page));
	await page.mouse.move(0, 0);
	await finish(held, null, 503);
	await failure(page).waitFor();
	const failed = await look(retry(page));
	const at = (opacity, cursor, border) => ({ opacity, cursor, border, background: 'surface', color: 'text-muted' });
	assert.deepEqual({ resting, hovered, failed }, {
		resting: at('0.55', 'wait', 'line'),
		hovered: at('0.55', 'wait', 'accent'),
		failed: at('1', 'pointer', 'line'),
	});
});
