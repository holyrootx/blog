import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const post = {
	id: 9001, title: '저장된 제목', content: '저장된 본문', excerpt: '요약', categoryId: 1,
	status: 'DRAFT', thumbnailImageUrl: '', updatedAt: '2026-10-04T00:00:00', publishedAt: null,
};
const postB = { ...post, id: 9002, title: 'B 제목', content: 'B 본문' };
const postC = { ...post, id: 9003, title: 'C 제목', content: 'C 본문' };
const draftKey = 'admin:post-draft:9001';
const keyB = 'admin:post-draft:9002';
const editedTitle = '편집 중인 제목';
const editedBody = '편집 중인 본문';
let server, browser, origin;

before(async () => {
	server = await createServer({
		root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { host: '127.0.0.1', port: 0 },
	});
	await server.listen();
	origin = new URL(server.resolvedUrls.local[0]).origin;
	const chrome = process.env.CHROME_PATH;
	browser = await chromium.launch({ headless: true, ...(chrome ? { executablePath: chrome } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });

async function openEditor(t, { edit = true } = {}) {
	const page = await browser.newPage({ serviceWorkers: 'block' });
	const writes = [], errors = [];
	page.on('pageerror', error => errors.push(error.message));
	t.after(async () => {
		await page.close();
		assert.deepEqual(writes, []);
		assert.deepEqual(errors, []);
	});
	page.setDefaultTimeout(5000);
	const fixtures = new Map([
		['/api/v1/admin/auth/me', { username: 'editor', role: 'ROLE_ADMIN' }],
		['/api/v1/admin/blog/categories', [{ id: 1, name: '분류', sortOrder: 1 }]],
		['/api/v1/admin/blog/sidebar/menus', []],
		['/api/v1/admin/blog/posts/9001', post],
		['/api/v1/admin/blog/posts/9002', postB],
		['/api/v1/admin/blog/posts/9003', postC],
		['/api/v1/admin/blog/posts', {
			items: [{ ...post, categoryName: '분류', views: 0 }], totalElements: 1, totalPages: 1,
			page: 0, size: 20, statusCounts: { all: 1, draft: 1 },
		}],
	]);
	await page.route('**/*', route => {
		const request = route.request();
		const url = new URL(request.url());
		if (request.method() !== 'GET') {
			writes.push([request.method(), url.pathname]);
			return route.abort();
		}
		if (url.origin !== origin) { return route.abort(); }
		if (!url.pathname.startsWith('/api/')) { return route.continue(); }
		const data = url.pathname.endsWith('/csrf')
			? { headerName: 'X-CSRF-TOKEN', token: 'fixture' }
			: fixtures.get(url.pathname) ?? null;
		return route.fulfill({ json: { success: true, data } });
	});
	await page.goto(origin + '/admin/posts/9001');
	const title = page.getByRole('textbox', { name: '제목', exact: true });
	const body = page.locator('.block-editor [contenteditable=true]').first();
	await page.getByText(post.content, { exact: true }).waitFor();
	// 이탈 직전 동기 보관을 겨냥한다. 실행 속도에 따라 2초 보관 타이머가 먼저 쓰지 않게 한다.
	await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
	await page.clock.pauseAt(new Date('2026-01-01T01:00:00Z'));
	if (edit) {
		await title.fill(editedTitle);
		await body.fill(editedBody);
	}
	return { page, title, body };
}

function failDraftWrite(page, key) {
	return page.evaluate(target => {
		const original = Storage.prototype.setItem;
		window.draftQuotaFailures = 0;
		Storage.prototype.setItem = function (name, value) {
			if (this === localStorage && name === target) {
				window.draftQuotaFailures++;
				throw new DOMException('test draft quota', 'QuotaExceededError');
			}
			return original.call(this, name, value);
		};
	}, key);
}

async function openAnotherEditor(page, target) {
	await page.evaluate(id => document.querySelector('#app').__vue_app__.config.globalProperties.$router.push({
		name: 'admin-post-edit', params: { postId: id },
	}), target.id);
	await page.getByText(target.content, { exact: true }).waitFor();
}

async function finishHeld(page, route, data) {
	const observed = page.waitForResponse(response => response.request() === route.request());
	await route.fulfill({ json: { success: true, data } });
	assert.equal(await (await observed).finished(), null);
	await page.clock.runFor(40);
}

async function reopen(page) {
	await page.waitForURL('**/admin/posts');
	await page.getByRole('link', { name: '저장된 제목 편집', exact: true }).press('Enter');
	await page.waitForURL('**/admin/posts/9001');
	await page.getByText(post.content, { exact: true }).waitFor();
}

test('정상 보관 후 목록에서 다시 열면 작성했던 제목과 본문을 복구한다', async t => {
	const { page, title, body } = await openEditor(t);
	await page.getByRole('link', { name: '목록', exact: true }).press('Enter');
	await reopen(page);
	const dialog = page.getByRole('dialog', { name: '작성 중이던 내용이 있습니다' });
	await dialog.getByRole('button', { name: '불러오기' }).press('Enter');
	await page.getByText(editedBody, { exact: true }).waitFor();
	assert.equal(await title.inputValue(), editedTitle);
	assert.equal(await body.textContent(), editedBody);
});

test('로컬 보관 실패는 이탈 결정을 기다리고 명시적으로 나간 뒤에는 서버 값이 열린다', async t => {
	const { page, title, body } = await openEditor(t);
	await failDraftWrite(page, draftKey);
	await page.getByRole('link', { name: '목록', exact: true }).press('Enter');
	const decision = page.getByRole('dialog', { name: '최근 변경 내용을 보관하지 못했습니다' });
	await decision.waitFor();
	assert.equal(new URL(page.url()).pathname, '/admin/posts/9001');
	assert.equal(await title.inputValue(), editedTitle);
	assert.equal(await body.textContent(), editedBody);
	assert.equal(await decision.getByRole('button', { name: '계속 편집' }).evaluate(button => button === document.activeElement), true);
	assert.match(await decision.innerText(), /최근 변경 내용을 복구하지 못할 수 있습니다/);
	await decision.getByRole('button', { name: '보관하지 않고 나가기' }).press('Enter');
	await reopen(page);
	assert.equal(await title.inputValue(), post.title);
	assert.equal(await body.textContent(), post.content);
	assert.equal(await page.getByRole('button', { name: '불러오기' }).count(), 0);
	assert.equal(await page.evaluate(key => localStorage.getItem(key), draftKey), null);
	assert.equal(await page.evaluate(() => window.draftQuotaFailures), 1);
});

test('늦은 A 삭제 응답은 B 보관본과 편집을 유지하고 B의 실패 이탈은 취소할 수 있다', async t => {
	const { page, title, body } = await openEditor(t, { edit: false });
	await openAnotherEditor(page, postB);
	await openAnotherEditor(page, post);
	const received = Promise.withResolvers();
	await page.route('**/api/v1/admin/blog/posts/9001', route => {
		if (route.request().method() !== 'DELETE') { return route.fallback(); }
		received.resolve(route);
	});
	await page.getByRole('button', { name: '삭제', exact: true }).press('Enter');
	const confirmation = page.getByRole('dialog', { name: '이 글을 삭제할까요?' });
	await confirmation.getByRole('button', { name: '삭제', exact: true }).press('Enter');
	const deletion = await received.promise;
	await confirmation.getByRole('button', { name: '취소', exact: true }).press('Enter');
	await page.goBack();
	await page.getByText(postB.content, { exact: true }).waitFor();
	await title.fill('보관된 B 제목');
	await body.fill('보관된 B 본문');
	await page.clock.runFor(2050);
	const backup = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), keyB);
	const stored = await backup();
	assert.equal(stored.form.content, '보관된 B 본문');
	await body.fill('아직 보관하지 않은 B 본문');
	await finishHeld(page, deletion, null);
	assert.equal(new URL(page.url()).pathname, '/admin/posts/9002');
	assert.deepEqual(await backup(), stored);
	assert.equal(await body.textContent(), '아직 보관하지 않은 B 본문');

	await failDraftWrite(page, keyB);
	await page.getByRole('link', { name: '목록', exact: true }).press('Enter');
	const decision = page.getByRole('dialog', { name: '최근 변경 내용을 보관하지 못했습니다' });
	await decision.getByRole('button', { name: '계속 편집' }).press('Enter');
	await decision.waitFor({ state: 'hidden' });
	assert.equal(new URL(page.url()).pathname, '/admin/posts/9002');
	assert.equal(await title.inputValue(), '보관된 B 제목');
	assert.equal(await body.textContent(), '아직 보관하지 않은 B 본문');
	assert.deepEqual(await backup(), stored);
	assert.equal(await page.getByRole('alert').filter({ hasText: '보관하지 못했습니다' }).isVisible(), true);
	assert.equal(await page.evaluate(() => window.draftQuotaFailures), 1);
});

test('B 로딩 중 C로 이동해도 A 내용이 B 키에 기록되거나 늦은 B가 C를 덮지 않는다', async t => {
	const { page, title, body } = await openEditor(t, { edit: false });
	await openAnotherEditor(page, postC);
	await openAnotherEditor(page, postB);
	await openAnotherEditor(page, post);
	await title.fill(editedTitle);
	await body.fill(editedBody);
	await page.evaluate(key => {
		localStorage.setItem(key, JSON.stringify({ savedAt: new Date().toISOString(), form: { title: 'B 기존 초안' } }));
		const original = Storage.prototype.setItem;
		window.writesToB = [];
		Storage.prototype.setItem = function (name, value) {
			if (this === localStorage && name === key) { window.writesToB.push(value); }
			return original.call(this, name, value);
		};
	}, keyB);
	const received = Promise.withResolvers();
	await page.route('**/api/v1/admin/blog/posts/9002', route => received.resolve(route));
	await page.goBack();
	const pendingB = await received.promise;
	await page.goBack();
	await page.getByText(postC.content, { exact: true }).waitFor();
	await finishHeld(page, pendingB, postB);
	assert.deepEqual(await page.evaluate(() => window.writesToB), []);
	const storedB = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), keyB);
	assert.equal(storedB.form.title, 'B 기존 초안');
	assert.equal(new URL(page.url()).pathname, '/admin/posts/9003');
	assert.equal(await title.inputValue(), postC.title);
	assert.equal(await body.textContent(), postC.content);
	assert.equal(await page.getByRole('dialog').count(), 0);
});
