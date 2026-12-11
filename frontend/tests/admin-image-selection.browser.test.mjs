import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const imagesPath = '/api/v1/admin/blog/images';
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
let server, browser;

before(async () => {
	server = await createServer({
		root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { port: 0, host: '127.0.0.1' },
	});
	await server.listen();
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });

async function openImages(t, pageTwoFailure) {
	const origin = new URL(server.resolvedUrls.local[0]).origin;
	const page = await browser.newPage({ serviceWorkers: 'block' });
	page.setDefaultTimeout(5000);
	t.after(() => page.close());
	const images = Array.from({ length: 22 }, (_, index) => ({
		id: 11 + index, originalName: `photo-${11 + index}.png`, byteSize: 4096, usages: [],
		url: 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg"/%3E',
		contentType: 'image/png', uploadedAt: '2026-11-01T00:00:00',
	}));
	const reads = [], cleanups = [];
	await page.route('**/*', route => {
		const url = new URL(route.request().url());
		const method = route.request().method();
		if (url.origin !== origin) {
			return route.abort();
		}
		if (!url.pathname.startsWith('/api/')) {
			return method === 'GET' ? route.continue() : route.abort();
		}
		if (method === 'POST' && url.pathname === imagesPath + '/cleanup') {
			const { imageIds } = route.request().postDataJSON();
			cleanups.push(imageIds);
			return ok(route, { requestedCount: imageIds.length, deletedCount: imageIds.length });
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
		if (url.pathname === imagesPath) {
			const number = Number(url.searchParams.get('page'));
			const size = Number(url.searchParams.get('size'));
			reads.push(number);
			if (pageTwoFailure && number === 1 && reads.length === 2) {
				return pageTwoFailure.then(() => route.fulfill({
					status: 503, json: { success: false, message: '이미지 목록 조회 실패' },
				}));
			}
			const remaining = images.filter(image => !cleanups.some(ids => ids.includes(image.id)));
			return ok(route, { items: remaining.slice(number * size, (number + 1) * size),
				totalElements: remaining.length, totalPages: Math.ceil(remaining.length / size) });
		}
		return ok(route);
	});
	await page.goto(origin + '/admin/images');
	const checkbox = id => page.getByRole('checkbox', { name: `${id}번 선택`, exact: true });
	await checkbox(11).waitFor();
	return { page, reads, cleanups, checkbox,
		selectAll: page.getByRole('checkbox', { name: '이 페이지 전체 선택' }),
		remove: page.getByRole('button', { name: '선택 삭제', exact: true }),
		dialog: page.getByRole('dialog', { name: '이미지 삭제', exact: true }),
		next: page.getByRole('button', { name: '다음 페이지' }),
	};
}

test('a pending or failed page read cannot delete images hidden from the previous page', async t => {
	const failure = Promise.withResolvers();
	const { page, reads, cleanups, checkbox, selectAll, remove, dialog, next } = await openImages(t, failure.promise);
	await checkbox(11).check();
	assert.equal(await remove.isEnabled(), true);

	async function selectionState() {
		return {
			visibleOldRows: await checkbox(11).count(),
			selectedCountShown: await page.getByText(/선택\s*1건/).isVisible(),
			removeDisabled: await remove.isDisabled(),
			selectAllDisabled: await selectAll.isDisabled(),
		};
	}
	await next.click();
	let pending;
	try {
		await page.locator('.admin-grid__skeleton').waitFor();
		pending = await selectionState();
	} finally {
		failure.resolve();
	}
	await page.getByText('이미지 목록 조회 실패', { exact: true }).waitFor();
	const emptySelection = { visibleOldRows: 0, selectedCountShown: false, removeDisabled: true, selectAllDisabled: true };
	assert.deepEqual({ pending, failed: await selectionState() }, { pending: emptySelection, failed: emptySelection });
	assert.equal(await dialog.count(), 0);
	assert.deepEqual(cleanups, []);

	await page.getByRole('button', { name: '다시 시도' }).click();
	await checkbox(31).waitFor();
	assert.equal(await remove.isDisabled(), true);
	assert.equal(await checkbox(31).isChecked(), false);
	await checkbox(31).check();
	await remove.click();
	await dialog.getByText('1장 · 4KB', { exact: true }).waitFor();
	await dialog.getByRole('button', { name: '삭제', exact: true }).click();
	await dialog.waitFor({ state: 'hidden' });
	await checkbox(32).waitFor();
	assert.equal(await checkbox(31).count(), 0);
	assert.equal(await remove.isDisabled(), true);
	assert.deepEqual(cleanups, [[31]]);
	assert.deepEqual(reads, [0, 1, 1, 1]);
});

test('successful server pagination clears old selection and select-all submits only the visible page', async t => {
	const { reads, cleanups, checkbox, selectAll, remove, dialog, next, page } = await openImages(t);
	await checkbox(11).check();
	await checkbox(12).check();
	await remove.click();
	await dialog.getByText('2장 · 8KB', { exact: true }).waitFor();
	await dialog.getByText('닫기', { exact: true }).click();
	assert.equal(await checkbox(11).isChecked(), true);
	await next.click();
	await checkbox(31).waitFor();
	assert.equal(await remove.isDisabled(), true);
	assert.equal(await selectAll.isChecked(), false);
	await selectAll.check();
	assert.equal(await checkbox(31).isChecked(), true);
	assert.equal(await checkbox(32).isChecked(), true);
	await remove.click();
	await dialog.getByRole('button', { name: '삭제', exact: true }).click();
	await page.getByText('조회조건에 맞는 이미지가 없습니다.', { exact: true }).waitFor();
	assert.deepEqual(cleanups, [[31, 32]]);
	assert.deepEqual(reads, [0, 1, 1]);
});
