import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, preview } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

const post = { id: 101, title: '이동 검증 글', categoryId: 1, categoryName: '개발', status: 'DRAFT',
	excerpt: '검증 요약', content: '검증 본문', thumbnailImageUrl: '', createdAt: '2026-11-28T09:00:00',
	updatedAt: '2026-11-28T09:00:00', views: 0 };
const deletedPost = { ...post, id: 202, title: '휴지통 검증 글', deletedAt: '2026-11-28T09:00:00',
	restoreUntil: '2026-12-28T09:00:00', restorable: true };
const category = { id: 1, name: '개발', sortOrder: 7, postCount: 12, updatedAt: '2026-11-28T09:00:00' };
const filters = { page: '3', size: '50', status: 'DRAFT', categoryId: '1', keyword: '이동' };
const expectedListQuery = { page: '2', size: '50', status: 'DRAFT', categoryId: '1', keyword: '이동', trash: 'false' };
const postListPath = '/admin/posts?' + new URLSearchParams(filters);
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
let server, browser, origin, outputDir;

before(async () => {
	outputDir = await mkdtemp(join(tmpdir(), 'blog-admin-edit-keyboard-'));
	const config = { root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		logLevel: 'error', plugins: [vue()], build: { outDir: outputDir } };
	await build(config);
	server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } });
	origin = new URL(server.resolvedUrls.local[0]).origin;
	// 새 탭이 about:blank에 멈추던 환경에서도 실제 브라우저와 같은 탭 전환을 검사한다.
	browser = await chromium.launch({
		headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chromium' }),
	});
});
after(async () => {
	await browser?.close();
	await server?.close();
	if (outputDir) {
		await rm(outputDir, { recursive: true, force: true });
	}
});

async function setup(t, width = 1280) {
	const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
	t.after(() => context.close());
	const requests = [], errors = [];
	const page = await context.newPage();
	page.setDefaultTimeout(5000);
	context.on('weberror', error => errors.push(error.error().message));
	t.after(() => assert.deepEqual(errors, []));
	await context.route('**/*', route => {
		const { origin: source, pathname: path, searchParams } = new URL(route.request().url());
		if (source !== origin || route.request().method() !== 'GET') return route.abort('blockedbyclient');
		if (!path.startsWith('/api/')) return route.continue();
		requests.push({ path, query: Object.fromEntries(searchParams) });
		if (path === '/api/v1/admin/auth/me') return ok(route, { username: 'test', role: 'ROLE_ADMIN' });
		if (path.endsWith('/csrf')) return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'fixture-only' });
		if (path.endsWith('/categories')) return ok(route, [category]);
		if (path === '/api/v1/admin/blog/posts') {
			const inTrash = searchParams.get('trash') === 'true';
			return ok(route, { items: [inTrash ? deletedPost : post], totalElements: inTrash ? 1 : 101,
				totalPages: inTrash ? 1 : 3, statusCounts: { all: 101, draft: 101, trash: 1 } });
		}
		if (path === '/api/v1/admin/blog/posts/101/views') {
			return ok(route, { postId: 101, postTitle: post.title, totalViews: 0, items: [],
				totalElements: 0, totalPages: 0, counts: {} });
		}
		if (path === '/api/v1/admin/blog/posts/101') return ok(route, post);
		return ok(route);
	});
	return { page, requests };
}

async function tabTo(page, control) {
	await page.getByRole('button', { name: '조회', exact: true }).focus();
	for (let step = 0; step < 12; step++) {
		await page.keyboard.press('Tab');
		if (await control.evaluate(element => element === document.activeElement)) return;
	}
	assert.fail('Expected the control to be in the Tab order');
}

const postRow = page => page.getByRole('row').filter({ hasText: post.title });
const editLink = page => postRow(page).getByRole('link', { name: `${post.title} 편집`, exact: true });

async function expectEditor(page) {
	// Modified clicks can open the editor in a background tab without animation frames.
	await page.waitForFunction(title => document.querySelector('input[placeholder="글 제목"]')?.value === title, post.title, { polling: 50 });
	const url = new URL(page.url());
	assert.equal(url.pathname, '/admin/posts/101');
	assert.deepEqual(Object.fromEntries(url.searchParams), filters);
}

test('Tab and Enter open the post title link with the applied list filters', async t => {
	const { page, requests } = await setup(t);
	await page.goto(origin + postListPath);
	const row = postRow(page);
	await row.waitFor();
	// The unapplied input must not get into the editor or return URL.
	await page.getByPlaceholder('제목 검색', { exact: true }).fill('미적용 검색어');
	const link = editLink(page);
	await link.waitFor({ timeout: 2000 });
	const href = new URL(await link.getAttribute('href'), page.url());
	assert.equal(href.pathname, '/admin/posts/101');
	assert.deepEqual(Object.fromEntries(href.searchParams), filters);
	await tabTo(page, link);
	await page.keyboard.press('Enter');
	await expectEditor(page);

	await page.goBack();
	await row.waitFor();
	assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), filters);
	assert.equal(await page.getByPlaceholder('제목 검색', { exact: true }).inputValue(), filters.keyword);
	assert.deepEqual(requests.filter(request => request.path === '/api/v1/admin/blog/posts').at(-1).query, expectedListQuery);
});

async function openEditorTab(page, link) {
	const context = page.context();
	assert.equal(context.pages().length, 1);
	await link.click({ modifiers: ['ControlOrMeta'] });

	// 클릭이 완료되기 전에 열린 탭도 놓치지 않고, 클릭 준비 시간을 새 탭의 제한 시간에 섞지 않는다.
	const editorTab = context.pages().find(tab => tab !== page)
		?? await context.waitForEvent('page', { timeout: 5000 });
	assert.notEqual(editorTab, page);
	await editorTab.waitForURL(url => url.pathname === '/admin/posts/101', { waitUntil: 'commit', timeout: 5000 });
	await editorTab.bringToFront();
	await expectEditor(editorTab);
	assert.equal(context.pages().length, 2);
	return editorTab;
}

test('the post title supports a modified click, and row and view actions stay separate', async t => {
	const { page, requests } = await setup(t);
	await page.goto(origin + postListPath);
	const row = postRow(page);
	await row.waitFor();
	const views = row.getByRole('button', { name: `${post.title} 조회 기록`, exact: true });
	await views.click();
	const dialog = page.getByRole('dialog', { name: '조회 기록', exact: true });
	await dialog.waitFor();
	assert.equal(page.url(), origin + postListPath);
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'detached' });
	await views.and(page.locator(':focus')).waitFor();
	const link = editLink(page);
	await link.waitFor({ timeout: 2000 });
	await link.click({ trial: true });
	const editorPath = '/api/v1/admin/blog/posts/101';
	// 빠른 응답은 클릭이 끝나기 전에 도착할 수 있어 먼저 구독한다.
	const [detail, editorTab] = await Promise.all([
		page.context().waitForEvent('response', {
			predicate: response => new URL(response.url()).pathname === editorPath,
			timeout: 30000,
		}),
		openEditorTab(page, link),
	]);
	assert.equal(detail.frame().page(), editorTab);
	assert.equal(detail.status(), 200);
	assert.equal(await detail.finished(), null);
	assert.equal(page.url(), origin + postListPath);
	await editorTab.close();

	await row.getByRole('cell', { name: '개발', exact: true }).click();
	await expectEditor(page);
	assert.equal(requests.filter(request => request.path === '/api/v1/admin/blog/posts/101').length, 2);
});

test('the trash title is plain text while its restore confirmation stays keyboard accessible', async t => {
	const { page, requests } = await setup(t);
	await page.goto(origin + '/admin/posts?status=TRASH');
	const row = page.getByRole('row').filter({ hasText: deletedPost.title });
	const title = row.getByRole('cell', { name: deletedPost.title, exact: true });
	await title.waitFor();
	assert.equal(await title.getByRole('link').count(), 0);
	await title.click();
	assert.equal(page.url(), origin + '/admin/posts?status=TRASH');
	await tabTo(page, row.getByRole('button', { name: '복구', exact: true }));
	await page.keyboard.press('Enter');
	await page.getByRole('dialog', { name: '이 글을 복구할까요?' }).waitFor();
	assert.equal(requests.some(request => request.path === '/api/v1/admin/blog/posts/202'), false);
});

for (const [width, key] of [[1280, 'Enter'], [390, 'Space']]) {
	test(`${width}px Tab and ${key} on the category name edit the row and restore focus when closed`, async t => {
		const { page, requests } = await setup(t, width);
		await page.goto(origin + '/admin/categories');
		const row = page.getByRole('row').filter({ hasText: category.name });
		await row.waitFor();
		const search = page.getByPlaceholder('카테고리 이름', { exact: true });
		await search.fill(category.name);
		await page.getByRole('button', { name: '조회', exact: true }).click();
		await row.waitFor();
		const name = row.getByRole('button', { name: `${category.name} 수정`, exact: true });
		await name.waitFor({ timeout: 2000 });
		const checkbox = row.getByRole('checkbox', { name: '1번 선택', exact: true });
		const dialog = page.getByRole('dialog', { name: '카테고리 수정', exact: true });
		await tabTo(page, checkbox);
		await page.keyboard.press('Space');
		assert.equal(await checkbox.isChecked(), true);
		assert.equal(await dialog.count(), 0);
		await page.keyboard.press('Tab');
		assert.equal(await name.evaluate(element => element === document.activeElement), true);
		await page.keyboard.press(key);
		await dialog.waitFor();
		assert.equal(await dialog.getByRole('textbox', { name: '이름', exact: true }).inputValue(), category.name);
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'hidden' });
		assert.equal(await name.evaluate(element => element === document.activeElement), true);
		assert.equal(await checkbox.isChecked(), true);
		await checkbox.click();
		assert.equal(await checkbox.isChecked(), false);
		assert.equal(await dialog.count(), 0);
		await row.getByRole('cell', { name: '12편', exact: true }).click();
		await dialog.waitFor();
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'hidden' });
		assert.equal(await search.inputValue(), category.name);
		assert.deepEqual(requests.filter(request => request.path === '/api/v1/admin/blog/categories').at(-1).query, { name: category.name });
	});
}
