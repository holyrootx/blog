import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const menuPath = '/api/v1/admin/blog/menus';
const sidebarPath = '/api/v1/admin/blog/sidebar/menus';
const item = { id: 11, menuName: '관리 메뉴', menuType: 'ITEM', visible: true, routePath: '/admin/menus' };
const group = { id: 1, menuName: '관리 그룹', menuType: 'GROUP', visible: true, items: [item] };
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const unavailable = route => route.fulfill({ status: 503, json: { success: false, message: '조회 실패' } });
let server, browser;

before(async () => {
	server = await createServer({
		root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, plugins: [vue()],
		server: { host: '127.0.0.1', port: 0 },
	});
	await server.listen();
	browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});

after(async () => { await browser?.close(); await server?.close(); });

async function openMenus(t, replyToSidebar) {
	const origin = new URL(server.resolvedUrls.local[0]).origin;
	const context = await browser.newContext({ serviceWorkers: 'block' });
	t.after(() => context.close());
	const page = await context.newPage();
	page.setDefaultTimeout(4000);
	let username = 'fixture-a';
	const trace = { sidebar: [], list: 0, saved: [], auth: [] };
	const errors = [];
	page.on('pageerror', error => errors.push(error.message));
	t.after(() => assert.deepEqual(errors, []));

	await context.route('**/*', route => {
		const req = route.request();
		const { origin: requestOrigin, pathname } = new URL(req.url());
		if (requestOrigin !== origin) {
			return route.abort();
		}
		if (req.method() === 'POST' && pathname === menuPath) {
			trace.saved.push(req.postDataJSON());
			return ok(route);
		}
		if (req.method() === 'POST' && pathname === '/api/v1/admin/auth/logout') {
			trace.auth.push('logout');
			username = '';
			return ok(route);
		}
		if (req.method() === 'POST' && pathname === '/api/v1/admin/auth/login') {
			trace.auth.push('login');
			username = req.postDataJSON().username;
			return ok(route, { username, role: 'ROLE_ADMIN' });
		}
		if (req.method() !== 'GET') {
			errors.push(req.method() + ' ' + pathname);
			return route.abort();
		}
		if (pathname === '/api/v1/admin/auth/me') {
			return ok(route, { username, role: 'ROLE_ADMIN' });
		}
		if (pathname.endsWith('/csrf')) {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'fixture-only' });
		}
		if (pathname === sidebarPath) {
			trace.sidebar.push(username);
			return replyToSidebar(route, trace.sidebar.length);
		}
		if (pathname === menuPath) {
			trace.list++;
			return ok(route, [{ ...group, items: [item, ...trace.saved.map(entry => ({ ...entry, id: 12 }))] }]);
		}
		return pathname.startsWith('/api/') ? ok(route) : route.continue();
	});
	await page.goto(origin + '/admin/menus');
	await page.locator('.admin-tree').getByText(group.menuName, { exact: true }).waitFor();
	const aside = page.getByRole('complementary', { name: '관리자 메뉴' });
	return { page, aside, trace, nav: aside.getByRole('navigation') };
}

async function saveMenu(page) {
	await page.getByRole('button', { name: '메뉴 추가', exact: true }).click();
	const dialog = page.getByRole('dialog', { name: '메뉴 추가' });
	await dialog.getByRole('textbox', { name: '메뉴명', exact: true }).fill('새 항목');
	await dialog.getByRole('textbox', { name: '경로', exact: true }).fill('/admin/posts');
	await dialog.getByRole('button', { name: '저장', exact: true }).click();
	await page.locator('.admin-tree').getByText('새 항목', { exact: true }).waitFor();
}

for (const afterSave of [false, true]) {
	test(afterSave ? '저장 뒤 실패한 사이드바만 다시 읽는다' : '첫 사이드바 조회 실패 후 키보드로 다시 읽는다', { timeout: 15000 }, async t => {
		const next = Promise.withResolvers();
		const { page, nav, aside, trace } = await openMenus(t, (route, count) => {
			if (afterSave && count === 1) {
				return ok(route, [group]);
			}
			if (count === (afterSave ? 2 : 1)) {
				return unavailable(route);
			}
			next.resolve(route);
		});
		if (afterSave) {
			await nav.getByRole('link', { name: item.menuName }).waitFor();
			await saveMenu(page);
		}
		await aside.getByRole('alert').waitFor();
		assert.equal(await nav.getByRole('link').count(), 0);
		assert.equal(await aside.getByRole('link').getAttribute('href'), '/');
		assert.equal(await aside.getByRole('button', { name: /로그아웃/ }).isVisible(), true);
		const retry = aside.getByRole('button', { name: /다시 시도/ });
		// 브랜드 다음에 실제 Tab으로 오류 복구 버튼에 진입한다.
		await aside.getByRole('link').focus();
		await page.keyboard.press('Tab');
		assert.equal(await retry.evaluate(button => button === document.activeElement), true);
		await page.keyboard.press('Enter');
		const request = await next.promise;
		assert.equal(await retry.isDisabled(), true);
		await page.keyboard.press('Enter');
		const items = afterSave ? [item, { ...trace.saved[0], id: 12 }] : [item];
		await ok(request, [{ ...group, items }]);
		await nav.getByRole('link', { name: item.menuName }).waitFor();
		if (afterSave) {
			assert.equal(await nav.getByRole('link', { name: '새 항목' }).getAttribute('href'), '/admin/posts');
		}
		assert.equal(await aside.getByRole('alert').count(), 0);
		assert.equal(await retry.count(), 0);
		assert.deepEqual(trace.sidebar, Array(afterSave ? 3 : 2).fill('fixture-a'));
		assert.equal(trace.list, afterSave ? 2 : 1);
		assert.equal(trace.saved.length, afterSave ? 1 : 0);
	});
}

async function observeSidebarReads(page) {
	await page.evaluate(() => {
		const read = Response.prototype.json;
		window.sidebarBodies = [];
		Response.prototype.json = async function (...args) {
			const body = await read.apply(this, args);
			if (new URL(this.url).pathname.endsWith('/sidebar/menus')) {
				window.sidebarBodies.push(body.data?.[0]?.menuName ?? '');
			}
			return body;
		};
	});
}

for (const newSession of [false, true]) {
	test(newSession ? '새 세션의 정상 빈 메뉴를 이전 세션의 늦은 응답이 바꾸지 않는다'
		: '저장 후 새 메뉴를 앞선 조회의 늦은 응답이 바꾸지 않는다', { timeout: 15000 }, async t => {
		const first = Promise.withResolvers();
		const nextSession = Promise.withResolvers();
		const { page, nav, aside, trace } = await openMenus(t, (route, count) => {
			if (newSession && count === 1) {
				return ok(route, [group]);
			}
			if (count === (newSession ? 2 : 1)) {
				first.resolve(route);
				return;
			}
			if (newSession) {
				nextSession.resolve(route);
				return;
			}
			return ok(route, [group]);
		});
		if (newSession) {
			await nav.getByRole('link', { name: item.menuName }).waitFor();
			await saveMenu(page);
		}
		const oldRequest = await first.promise;
		await observeSidebarReads(page);
		if (newSession) {
			await aside.getByRole('button', { name: /로그아웃/ }).click();
			await page.getByLabel('아이디').fill('fixture-b');
			await page.getByLabel('비밀번호').fill('fixture-only');
			await page.getByRole('button', { name: '로그인', exact: true }).click();
			await aside.getByRole('button', { name: /fixture-b/ }).waitFor();
			const currentRequest = await nextSession.promise;
			assert.equal(await nav.getByRole('link').count(), 0);
			await ok(currentRequest, []);
		} else {
			await saveMenu(page);
			await nav.getByRole('link', { name: item.menuName }).waitFor();
		}
		await page.waitForFunction(() => window.sidebarBodies.length === 1);
		await ok(oldRequest, [{ ...item, menuName: '이전 메뉴' }]);
		await page.waitForFunction(() => window.sidebarBodies.includes('이전 메뉴'));
		await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		assert.equal(await nav.getByRole('link', { name: '이전 메뉴' }).count(), 0);
		assert.equal(await nav.getByRole('link').count(), newSession ? 0 : 1);
		assert.equal(await aside.getByRole('alert').count(), 0);
		assert.equal(await aside.getByRole('button', { name: /다시 시도/ }).count(), 0);
		assert.deepEqual(trace.sidebar, newSession ? ['fixture-a', 'fixture-a', 'fixture-b'] : ['fixture-a', 'fixture-a']);
		assert.deepEqual(trace.auth, newSession ? ['logout', 'login'] : []);
	});
}
