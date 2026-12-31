import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

let server, browser, page;

before(async () => {
	server = await createServer({
		root: process.env.TEST_APP_ROOT || fileURLToPath(new URL('..', import.meta.url)),
		configFile: false,
		plugins: [vue()],
		server: { host: '127.0.0.1', port: 0 },
	});
	await server.listen();
	browser = await chromium.launch({
		headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
	});
});
afterEach(async () => { await page?.close(); });
after(async () => { await browser?.close(); await server?.close(); });

async function openPage(path, width, colorScheme) {
	page = await browser.newPage({ viewport: { width, height: 844 }, colorScheme, serviceWorkers: 'block' });
	page.setDefaultTimeout(8000);
	const origin = new URL(server.resolvedUrls.local[0]).origin;
	await page.route('**/*', route => {
		const url = new URL(route.request().url());
		if (url.origin !== origin) { return route.abort('blockedbyclient'); }
		if (!url.pathname.startsWith('/api/')) { return route.continue(); }
		const ok = data => route.fulfill({ json: { success: true, data } });
		if (url.pathname === '/api/v1/blog/posts/1') {
			return ok({ id: 1, title: '초점 확인', content: '본문', publishedAt: '2026-12-01T00:00:00', views: 1 });
		}
		if (url.pathname === '/api/v1/blog/posts') {
			return route.fulfill({ status: 503, json: { success: false, message: '목록 불러오기 실패' } });
		}
		if (url.pathname.endsWith('/comments')) { return ok({ items: [], total: 0, hasNext: false }); }
		if (url.pathname.endsWith('/related') || url.pathname.endsWith('/categories')) { return ok([]); }
		return ok(null);
	});
	await page.goto(origin + path);
}

const appearance = locator => locator.evaluate(button => {
	const style = getComputedStyle(button);
	const probe = document.createElement('span');
	probe.hidden = true;
	probe.style.color = 'var(--accent-strong)';
	button.parentElement.append(probe);
	const strong = getComputedStyle(probe).color;
	probe.remove();
	return {
		keyboard: button.matches(':focus-visible'),
		outline: style.outlineStyle,
		width: style.outlineWidth,
		offset: style.outlineOffset,
		strong: style.outlineColor === strong,
	};
});

for (const width of [1280, 390]) {
	for (const theme of ['light', 'dark']) {
		test(`${width} ${theme} 공개 버튼은 Tab으로 이동할 때만 초점 테두리를 보이고 마우스를 올려도 유지한다`, async () => {
			await openPage('/posts/1', width, theme);
			const refresh = page.getByRole('button', { name: '댓글 새로고침' });
			const login = page.getByRole('button', { name: '로그인하고 댓글 쓰기' });
			const ring = { keyboard: true, outline: 'solid', width: '2px', offset: '2px', strong: true };

			await login.waitFor();
			await refresh.focus();
			await page.keyboard.press('Tab');
			assert.deepEqual(await appearance(login), ring);
			await login.hover();
			assert.deepEqual(await appearance(login), ring);
			await page.keyboard.press('Shift+Tab');
			assert.deepEqual(await appearance(refresh), ring);
			assert.equal((await appearance(login)).outline, 'none');

			// 마우스 초점만 확인하고 로그인 화면으로 넘어가지 않도록 밖에서 뗀다.
			await login.hover();
			await page.mouse.down();
			const pressed = await appearance(login);
			await page.mouse.move(0, 0);
			await page.mouse.up();
			assert.equal(pressed.keyboard, false);
			assert.equal(pressed.outline, 'none');
		});
	}
}

test('글 목록 오류 문구 바로 아래의 다시 시도 버튼은 초점 테두리를 안쪽에 그린다', async () => {
	await openPage('/posts', 390, 'light');
	const retry = page.getByRole('button', { name: '다시 시도', exact: true });
	await retry.focus();
	await page.keyboard.press('Shift+Tab');
	await page.keyboard.press('Tab');
	const ring = await appearance(retry);
	assert.equal(ring.keyboard, true);
	assert.equal(ring.outline, 'solid');
	assert.equal(ring.width, '2px');
	assert.equal(ring.strong, true);
	assert.ok(parseFloat(ring.offset) + parseFloat(ring.width) <= 0);
});
