import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

const base = '/api/v1/admin/blog';
const sidebar = `${base}/sidebar/menus`;
const updatedAt = '2026-12-01T00:00:00';
const initialName = '테스트 기존';
const nameA = '테스트 A';
const nameB = '테스트 B';
const failure = '테스트 저장 실패';
const cases = [
	{ path: 'categories', create: '카테고리 추가', edit: '카테고리 수정', label: '이름', nameField: 'name', list: 'table',
		confirmDelete: '이 카테고리를 삭제할까요?' },
	{ path: 'menus', create: '메뉴 추가', edit: '그룹 수정', label: '메뉴명', nameField: 'menuName', list: '.admin-tree',
		confirmDelete: '이 그룹을 삭제할까요?' },
];
let server, browser;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const rejectSave = (route, status) => route.fulfill({ status, json: {
	success: false, code: status === 409 ? 'TEST_CONFLICT' : 'TEST_UNAVAILABLE', message: failure,
} });

before(async () => {
	server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)),
		configFile: false, plugins: [vue()], server: { host: '127.0.0.1', port: 0 } });
	await server.listen();
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });

async function openScreen(t, spec) {
	const origin = new URL(server.resolvedUrls.local[0]).origin;
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
	t.after(() => context.close());
	const page = await context.newPage();
	page.setDefaultTimeout(5000);
	const listPath = `${base}/${spec.path}`;
	const isMenu = spec.path === 'menus';
	const initial = { id: 1, [spec.nameField]: initialName, sortOrder: 1, updatedAt,
		...(isMenu ? { menuType: 'GROUP', visible: true, items: [] } : { postCount: 0 }) };
	const items = [initial];
	const writes = [];
	let unexpectedWrites = 0;
	const errors = [];
	page.on('pageerror', error => errors.push(error.message));
	t.after(() => {
		assert.deepEqual(errors, []);
		assert.equal(unexpectedWrites, 0);
	});
	const refreshes = [];
	let nextWrite, nextList, sidebarReads = 0;
	await context.route('**/*', (route) => {
		const request = route.request();
		const { origin: requestOrigin, pathname, searchParams } = new URL(request.url());
		if (requestOrigin !== origin) {
			return route.abort();
		}
		const method = request.method();
		if ((pathname === listPath && method === 'POST') || (pathname === `${listPath}/1` && ['PUT', 'DELETE'].includes(method))) {
			writes.push({ method, path: pathname, body: request.postDataJSON() });
			assert.ok(nextWrite, 'wait for the actual route before sending a test response');
			nextWrite.resolve(route);
			nextWrite = null;
			return;
		}
		if (method !== 'GET' && method !== 'HEAD') {
			unexpectedWrites++;
			return route.abort();
		}
		if (pathname === '/api/v1/admin/auth/me') {
			return ok(route, { username: 'test', role: 'ROLE_ADMIN' });
		}
		if (pathname.endsWith('/csrf')) {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'fixture-only' });
		}
		if (pathname === sidebar) {
			sidebarReads++;
			return ok(route, isMenu ? items : []);
		}
		if (pathname === listPath) {
			const term = searchParams.get(spec.nameField);
			const visible = items.filter(item => !term || item[spec.nameField].includes(term));
			refreshes.push(term);
			if (nextList) {
				nextList.resolve({ route, visible });
				nextList = null;
				return;
			}
			return ok(route, visible);
		}
		return pathname.startsWith('/api/') ? ok(route) : route.continue();
	});
	const row = name => page.locator(spec.list).getByText(name, { exact: true });
	await page.goto(`${origin}/admin/${spec.path}`);
	await row(initialName).waitFor();
	await page.getByRole('textbox', { name: spec.label, exact: true }).fill('테스트');
	await page.getByRole('button', { name: '조회', exact: true }).click();
	await row(initialName).waitFor();
	const initialRefreshes = refreshes.length;
	const initialSidebarReads = sidebarReads;

	return {
		page, row, writes,
		input: dialog => dialog.getByRole('textbox', { name: spec.label, exact: true }),
		async create(name) {
			await page.getByRole('button', { name: spec.create, exact: true }).click();
			const dialog = page.getByRole('dialog', { name: spec.create, exact: true });
			if (isMenu) {
				await dialog.getByRole('button', { name: '그룹', exact: true }).click();
			}
			await this.input(dialog).fill(name);
			return dialog;
		},
		async start(dialog, action = '저장') {
			const held = Promise.withResolvers();
			nextWrite = held;
			await dialog.getByRole('button', { name: action, exact: true }).click();
			return held.promise;
		},
		async accept(route) {
			const body = route.request().postDataJSON();
			if (route.request().method() === 'DELETE') {
				items.splice(items.indexOf(initial), 1);
			} else if (route.request().method() === 'PUT') {
				Object.assign(initial, body);
			} else {
				items.push({ ...initial, ...body, id: items.length + 1 });
			}
			await ok(route);
		},
		holdList() {
			nextList = Promise.withResolvers();
			return nextList.promise;
		},
		assertRefreshes(count) {
			assert.deepEqual(refreshes.slice(initialRefreshes), Array(count).fill('테스트'));
			assert.equal(sidebarReads - initialSidebarReads, isMenu ? count : 0);
		},
	};
}

const saveButton = dialog => dialog.getByRole('button', { name: '저장', exact: true });
const pendingButton = dialog => dialog.getByRole('button', { name: '저장 중…', exact: true });
const close = async dialog => {
	await dialog.getByRole('button', { name: '닫기', exact: true }).last().click();
	await dialog.waitFor({ state: 'detached' });
};
const waitForSave = dialog => saveButton(dialog).and(dialog.locator(':enabled')).waitFor();

for (const spec of cases) {
	for (const status of [200, 503]) {
		test(`${spec.path}: 늦은 A 응답 ${status}이 다시 연 B 폼에 적용되지 않는다`, { timeout: 15000 }, async (t) => {
			const app = await openScreen(t, spec);
			const a = await app.create(nameA);
			const old = await app.start(a);
			assert.equal(await pendingButton(a).isDisabled(), true);
			await close(a);
			const b = await app.create(nameB);
			const sawOldProgress = await pendingButton(b).count();
			assert.equal(await b.locator('button.admin-button--solid').isDisabled(), true);
			assert.equal(app.writes.length, 1);

			if (status === 200) {
				const refresh = app.holdList();
				await app.accept(old);
				const { route, visible } = await refresh;
				await ok(route, visible);
				await app.row(nameA).waitFor();
				assert.equal(await b.isVisible(), true, 'previous success must not close the new form');
			} else {
				await rejectSave(old, status);
				await waitForSave(b);
				assert.equal(await b.locator('.admin-form-error').count(), 0);
				assert.equal(await app.page.getByText(failure, { exact: true }).count(), 0);
			}

			assert.equal(sawOldProgress, 0);
			assert.equal(await app.input(b).inputValue(), nameB);
			const next = await app.start(b);
			await app.accept(next);
			await b.waitFor({ state: 'detached' });
			await app.row(nameB).waitFor();
			await app.page.getByText(/등록했습니다\./).waitFor();
			assert.deepEqual(app.writes.map(write => write.body[spec.nameField]), [nameA, nameB]);
			app.assertRefreshes(status === 200 ? 2 : 1);
		});
	}

	test(`${spec.path}: 자기 수정의 409는 입력을 유지하고 재시도 성공 뒤 목록을 갱신한다`, { timeout: 15000 }, async (t) => {
		const app = await openScreen(t, spec);
		await app.row(initialName).click();
		const dialog = app.page.getByRole('dialog', { name: spec.edit, exact: true });
		await app.input(dialog).fill(nameB);
		const first = await app.start(dialog);
		await rejectSave(first, 409);
		await dialog.locator('.admin-form-error').getByText(failure, { exact: true }).waitFor();
		assert.equal(await app.input(dialog).inputValue(), nameB);
		app.assertRefreshes(0);
		const retry = await app.start(dialog);
		assert.equal(await dialog.locator('.admin-form-error').count(), 0);
		await app.accept(retry);
		await dialog.waitFor({ state: 'detached' });
		await app.row(nameB).waitFor();
		await app.page.getByText(/수정했습니다\./).waitFor();
		assert.deepEqual(app.writes.map(write => [write.method, write.body.updatedAt, write.body[spec.nameField]]),
			[['PUT', updatedAt, nameB], ['PUT', updatedAt, nameB]]);
		app.assertRefreshes(1);
	});

	test(`${spec.path}: 자기 저장이 닫힌 뒤 시작한 B 폼은 A 목록 갱신과 독립적이다`, { timeout: 15000 }, async (t) => {
		const app = await openScreen(t, spec);
		const a = await app.create(nameA);
		const held = await app.start(a);
		const refresh = app.holdList();
		await app.accept(held);
		const { route, visible } = await refresh;
		await a.waitFor({ state: 'detached' });
		const b = await app.create(nameB);
		const sawOldProgress = await pendingButton(b).count();
		assert.equal(await b.locator('button.admin-button--solid').isDisabled(), true);
		assert.equal(app.writes.length, 1);

		await ok(route, visible);
		await waitForSave(b);
		await app.row(nameA).waitFor();
		assert.equal(await app.input(b).inputValue(), nameB);
		assert.equal(await app.page.getByText(/등록했습니다\./).count(), 0);
		assert.equal(sawOldProgress, 0);
		const next = await app.start(b);
		await app.accept(next);
		await b.waitFor({ state: 'detached' });
		await app.row(nameB).waitFor();
		await app.page.getByText(/등록했습니다\./).waitFor();
		assert.equal(app.writes.length, 2);
		app.assertRefreshes(2);
	});

	for (const status of [200, 409]) {
		test(`${spec.path}: 늦은 단건 삭제 ${status}이 다른 모달과 입력을 건드리지 않는다`, { timeout: 15000 }, async (t) => {
			const app = await openScreen(t, spec);
			await app.row(initialName).click();
			const edit = app.page.getByRole('dialog', { name: spec.edit, exact: true });
			const confirmation = app.page.getByRole('dialog', { name: spec.confirmDelete, exact: true });
			await edit.getByRole('button', { name: '삭제', exact: true }).click();
			const previous = await app.start(confirmation, '삭제');
			assert.equal(await confirmation.getByRole('button', { name: '삭제 중…', exact: true }).isDisabled(), true);
			await confirmation.getByRole('button', { name: '취소', exact: true }).click();
			await confirmation.waitFor({ state: 'detached' });
			await close(edit);
			const nextDialog = await app.create(nameB);
			assert.equal(await saveButton(nextDialog).isDisabled(), true);
			assert.equal(app.writes.length, 1);

			if (status === 200) {
				const refresh = app.holdList();
				await app.accept(previous);
				const { route, visible } = await refresh;
				await ok(route, visible);
				await app.page.getByText(/조회조건에 맞는 .+ 없습니다\./).waitFor();
				assert.equal(await nextDialog.isVisible(), true);
				assert.equal(await app.page.getByText(/삭제했습니다\./).count(), 0);
				app.assertRefreshes(1);
			} else {
				await rejectSave(previous, status);
				await waitForSave(nextDialog);
				assert.equal(await nextDialog.locator('.admin-form-error').count(), 0);
				assert.equal(await app.page.getByText(failure, { exact: true }).count(), 0);
				app.assertRefreshes(0);
			}

			assert.equal(await app.input(nextDialog).inputValue(), nameB);
			const next = await app.start(nextDialog);
			await app.accept(next);
			await nextDialog.waitFor({ state: 'detached' });
			await app.row(nameB).waitFor();
			await app.page.getByText(/등록했습니다\./).waitFor();
			assert.deepEqual(app.writes.map(({ method, path }) => [method, path]),
				[['DELETE', `${base}/${spec.path}/1`], ['POST', `${base}/${spec.path}`]]);
			app.assertRefreshes(status === 200 ? 2 : 1);
		});
	}

	test(`${spec.path}: 자기 단건 삭제 409는 편집 입력을 유지하고 재시도 성공 시 닫힌다`, { timeout: 15000 }, async (t) => {
		const app = await openScreen(t, spec);
		await app.row(initialName).click();
		const edit = app.page.getByRole('dialog', { name: spec.edit, exact: true });
		const confirmation = app.page.getByRole('dialog', { name: spec.confirmDelete, exact: true });
		const remove = edit.getByRole('button', { name: '삭제', exact: true });
		await app.input(edit).fill(nameB);
		await remove.click();
		const first = await app.start(confirmation, '삭제');
		await rejectSave(first, 409);
		await confirmation.waitFor({ state: 'detached' });
		await edit.locator('.admin-form-error').getByText(failure, { exact: true }).waitFor();
		assert.equal(await app.input(edit).inputValue(), nameB);
		app.assertRefreshes(0);
		await remove.click();
		const retry = await app.start(confirmation, '삭제');
		await app.accept(retry);
		await edit.waitFor({ state: 'detached' });
		await confirmation.waitFor({ state: 'detached' });
		await app.page.getByText(/삭제했습니다\./).waitFor();
		assert.equal(await app.row(initialName).count(), 0);
		assert.deepEqual(app.writes.map(({ method, path }) => [method, path]),
			[['DELETE', `${base}/${spec.path}/1`], ['DELETE', `${base}/${spec.path}/1`]]);
		app.assertRefreshes(1);
	});
}
