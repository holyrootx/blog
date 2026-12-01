import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const path = '/api/v1/admin/blog/categories';
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
let server, browser;

before(async () => {
	server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { port: 0, host: '127.0.0.1' } });
	await server.listen();
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });

async function openCategories(t) {
	const origin = new URL(server.resolvedUrls.local[0]).origin;
	const page = await browser.newPage({ serviceWorkers: 'block' });
	page.setDefaultTimeout(5000);
	t.after(() => page.close());
	const rows = Array.from({ length: 12 }, (_, index) => ({
		id: 11 + index, name: index === 0 ? '분류 A' : index === 11 ? '분류 B' : `중간 ${index}`,
		sortOrder: index + 1, postCount: 0,
	}));
	const reads = [], deletions = [];
	let holdSearch;
	await page.route('**/*', route => {
		const url = new URL(route.request().url());
		const method = route.request().method();
		if (url.origin !== origin) {
			return route.abort();
		}
		if (!url.pathname.startsWith('/api/')) {
			return method === 'GET' ? route.continue() : route.abort();
		}
		if (method === 'DELETE' && url.pathname.startsWith(path + '/')) {
			const id = Number(url.pathname.slice(path.length + 1));
			const index = rows.findIndex(row => row.id === id);
			assert.notEqual(index, -1);
			deletions.push(id);
			rows.splice(index, 1);
			return ok(route);
		}
		assert.equal(method, 'GET');
		if (url.pathname === '/api/v1/admin/auth/me') {
			return ok(route, { username: 'test', role: 'ROLE_ADMIN' });
		}
		if (url.pathname.endsWith('/csrf')) {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'fixture' });
		}
		if (url.pathname.endsWith('/sidebar/menus')) {
			return ok(route, []);
		}
		if (url.pathname === path) {
			const name = url.searchParams.get('name') || '';
			reads.push(name);
			if (holdSearch) {
				holdSearch.resolve(route);
				holdSearch = null;
				return;
			}
			return ok(route, rows.filter(row => row.name.includes(name)));
		}
		return ok(route);
	});
	await page.goto(origin + '/admin/categories');
	const checkbox = id => page.getByRole('checkbox', { name: `${id}번 선택`, exact: true });
	await checkbox(11).waitFor();
	return {
		page, reads, deletions, checkbox,
		remove: page.getByRole('button', { name: '선택 삭제', exact: true }),
		confirm: page.getByRole('dialog', { name: '선택한 카테고리를 삭제할까요?', exact: true }),
		async startSearch() {
			const pending = Promise.withResolvers();
			holdSearch = pending;
			const timer = setTimeout(() => pending.reject(new Error('Category search GET did not arrive')), 5000);
			try {
				const [route] = await Promise.all([pending.promise, page.getByRole('button', { name: '조회', exact: true }).click()]);
				return route;
			} finally {
				clearTimeout(timer);
				holdSearch = null;
			}
		},
	};
}

test('a failed category search cannot delete a selection from the previous results', async t => {
	const { page, reads, deletions, checkbox, remove, confirm, startSearch } = await openCategories(t);
	await checkbox(11).check();
	const field = page.getByPlaceholder('카테고리 이름');
	await field.fill('분류 B');
	assert.equal(await remove.isEnabled(), true);
	const request = await startSearch();
	await page.locator('.admin-grid__skeleton').waitFor();
	assert.equal(await checkbox(11).count(), 0);
	assert.equal(await remove.isDisabled(), true);
	assert.equal(await page.locator('.admin-toolbar__selected').count(), 0);
	await request.fulfill({ status: 503, json: { success: false, message: '조회 실패' } });
	await page.getByText('카테고리를 불러오지 못했습니다.', { exact: true }).waitFor();
	assert.equal(await field.inputValue(), '분류 B');
	assert.equal(await remove.isDisabled(), true);
	assert.equal(await confirm.count(), 0);
	assert.deepEqual(deletions, []);

	await page.getByRole('button', { name: '다시 시도', exact: true }).click();
	await checkbox(22).waitFor();
	assert.equal(await remove.isDisabled(), true);
	await checkbox(22).check();
	await remove.click();
	assert.equal(await confirm.locator('.admin-category__confirm').innerText(), '분류 B');
	await confirm.getByRole('button', { name: '삭제', exact: true }).click();
	await page.getByText('조회조건에 맞는 카테고리가 없습니다.', { exact: true }).waitFor();
	assert.deepEqual(deletions, [22]);
	assert.deepEqual(reads, ['', '분류 B', '분류 B', '분류 B']);
});

test('local pagination keeps the selected category names across pages', async t => {
	const { page, checkbox, remove, confirm, reads, deletions } = await openCategories(t);
	await checkbox(11).check();
	await page.getByRole('button', { name: '다음 페이지' }).click();
	await checkbox(22).check();
	await page.getByRole('button', { name: '이전 페이지' }).click();
	assert.equal(await checkbox(11).isChecked(), true);
	await remove.click();
	assert.equal(await confirm.locator('.admin-category__confirm').innerText(), '분류 A, 분류 B');
	await confirm.getByRole('button', { name: '취소', exact: true }).click();
	assert.deepEqual(reads, ['']);
	assert.deepEqual(deletions, []);
});
