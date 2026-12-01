import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

let server, browser, page, posts, requests, errors, holdSave, pendingSave, saveFailure;
let createRequest, createdPostRead;
let nextListRequest;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const postEndpoint = '/api/v1/admin/blog/posts';
const newPostId = 102;
const newPostPath = `/admin/posts/${newPostId}`;
const creationFailure = '새 글 저장에 실패했습니다.';
const filters = { page: '3', size: '50', status: 'DRAFT', categoryId: '1', keyword: '이동' };
const title = () => page.getByPlaceholder('글 제목', { exact: true });
const save = () => page.getByRole('button', { name: '임시저장', exact: true });
const category = () => page.locator('.admin-field').filter({
	has: page.locator('.admin-field__label').filter({ hasText: /^카테고리$/ }),
});
const baseUrl = () => server.resolvedUrls.local[0];
const listUrl = (query = {}) => `${baseUrl()}admin/posts?${new URLSearchParams(query)}`;
const listRequests = () => requests.filter(r => r.method === 'GET' && r.path === '/api/v1/admin/blog/posts');
const query = () => Object.fromEntries(new URL(page.url()).searchParams);

before(async () => {
	server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { host: '127.0.0.1', port: 0 } });
	await server.listen();
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });
beforeEach(async () => {
	posts = Array.from({ length: 101 }, (_, index) => ({
		id: index + 1, title: `이동 검증 글 ${index + 1}`, categoryId: 1, categoryName: '개발',
		status: 'DRAFT', excerpt: '저장된 요약', content: '저장된 본문', thumbnailImageUrl: '',
		createdAt: '2026-10-11T10:00:00', updatedAt: '2026-10-11T10:00:00', views: 0,
	}));
	requests = []; errors = []; holdSave = false; pendingSave = null; saveFailure = null;
	createRequest = null; createdPostRead = null;
	nextListRequest = null;
	page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
	page.setDefaultTimeout(6000);
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/api/v1/**', async route => {
		const url = new URL(route.request().url());
		const path = url.pathname;
		const method = route.request().method();
		requests.push({ path, method, query: Object.fromEntries(url.searchParams),
			body: route.request().postData() ? route.request().postDataJSON() : null });
		if (path === '/api/v1/admin/auth/me') {
			return ok(route, { username: 'test', role: 'ROLE_ADMIN' });
		}
		if (path.endsWith('/csrf')) {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'test' });
		}
		if (path.endsWith('/categories')) {
			return ok(route, [
				{ id: 1, name: '개발', sortOrder: 1 }, { id: 2, name: '일상', sortOrder: 2 },
			]);
		}
		if (path === '/api/v1/admin/blog/posts') {
			if (method === 'POST' && createRequest) {
				createRequest.resolve(route);
				return;
			}
			const q = url.searchParams;
			if (method === 'GET' && nextListRequest) {
				nextListRequest.resolve(route);
				nextListRequest = null;
				return;
			}
			const filtered = posts.filter(post => (!q.get('keyword') || post.title.includes(q.get('keyword')))
				&& (!q.get('categoryId') || String(post.categoryId) === q.get('categoryId')));
			const matching = filtered.filter(post => !q.get('status') || post.status === q.get('status'));
			const size = Number(q.get('size') || 20);
			const index = Number(q.get('page') || 0);
			return ok(route, { items: matching.slice(index * size, (index + 1) * size),
				totalElements: matching.length, totalPages: Math.ceil(matching.length / size),
				statusCounts: { all: filtered.length, draft: filtered.filter(post => post.status === 'DRAFT').length,
					published: filtered.filter(post => post.status === 'PUBLISHED').length }, page: index, size });
		}
		if (path === `${postEndpoint}/${newPostId}`) {
			if (createdPostRead) {
				createdPostRead.resolve(route);
				createdPostRead = null;
				return;
			}
			return ok(route, posts.find(post => post.id === newPostId));
		}
		if (path === `${postEndpoint}/${newPostId}/publish`) {
			posts.find(post => post.id === newPostId).status = 'PUBLISHED';
			return ok(route);
		}
		if (path === '/api/v1/admin/blog/posts/101') {
			const post = posts.find(item => item.id === 101);
			if (method === 'PUT') {
				const body = route.request().postDataJSON();
				const complete = () => {
					if (saveFailure) {
						return route.fulfill({ status: saveFailure, json: {
							success: false, code: 'POST_CONFLICT', message: '다른 곳에서 먼저 수정했습니다.',
						} });
					}
					Object.assign(post, body, { updatedAt: '2026-10-11T10:01:00' });
					return ok(route);
				};
				if (holdSave) { pendingSave = complete; return; }
				return complete();
			}
			return ok(route, post);
		}
		if (path.endsWith('/101/publish') || path.endsWith('/101/unpublish')) {
			posts.find(post => post.id === 101).status = path.endsWith('/unpublish') ? 'DRAFT' : 'PUBLISHED';
			return ok(route);
		}
		return ok(route, null);
	});
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

async function openEditorFromList() {
	await page.goto(listUrl(filters));
	await page.getByRole('row').filter({ hasText: '이동 검증 글 101' }).click();
	await page.waitForURL('**/admin/posts/101?**');
	await page.waitForFunction(() => document.querySelector('input[placeholder="글 제목"]')?.value === '이동 검증 글 101');
}

async function waitForList() {
	await page.waitForURL(url => url.pathname === '/admin/posts');
	await page.waitForFunction(() => !document.querySelector('.admin-grid__loading'));
}

async function holdListRequestDuring(navigate) {
	const pending = Promise.withResolvers();
	nextListRequest = pending;
	const timer = setTimeout(() => pending.reject(new Error('Timed out waiting for the admin post list GET')), 6000);
	try {
		const [route] = await Promise.all([pending.promise, navigate()]);
		return route;
	} finally {
		clearTimeout(timer);
		if (nextListRequest === pending) nextListRequest = null;
	}
}

async function openNewPost() {
	await page.getByRole('link', { name: '새 글 쓰기', exact: true }).click();
	await page.waitForURL('**/admin/posts/new');
	await title().waitFor();
}

async function fillNewPost(heading) {
	await title().fill(heading);
	await category().getByRole('combobox').click();
	await page.getByRole('option', { name: '개발', exact: true }).click();
	await page.getByPlaceholder('목록 카드와 검색 결과에 쓰입니다.').fill('테스트 요약');
	await page.locator('[contenteditable=true]').first().fill('테스트 본문');
}

async function startCreate(action = 'save') {
	createRequest = Promise.withResolvers();
	if (action === 'publish') {
		await page.getByRole('button', { name: '발행', exact: true }).click();
		await page.getByRole('dialog').getByRole('button', { name: '확인', exact: true }).click();
	} else {
		await save().click();
	}
	return createRequest.promise;
}

function createdPost(route) {
	const post = { ...route.request().postDataJSON(), id: newPostId, status: 'DRAFT',
		updatedAt: '2026-10-11T10:02:00' };
	posts.push(post);
	return post;
}

const postWrites = () => requests.filter(({ method }) => method === 'POST').map(({ path }) => path);
const draft = (id) => page.evaluate(key => JSON.parse(localStorage.getItem(`admin:post-draft:${key}`)), id);

async function observeResponseConsumption() {
	await page.addInitScript(() => {
		const fetch = window.fetch.bind(window);
		window.handledPostResponses = [];
		window.fetch = async (input, options) => {
			const response = await fetch(input, options);
			const path = new URL(response.url).pathname;
			if (path.startsWith('/api/v1/admin/blog/posts')) {
				const read = response.json.bind(response);
				response.json = async () => {
					const data = await read();
					// Let the actual API continuation and the resulting Vue updates run.
					requestAnimationFrame(() => requestAnimationFrame(() => {
						window.handledPostResponses.push(`${options?.method || 'GET'} ${path}`);
					}));
					return data;
				};
			}
			return response;
		};
	});
}

async function waitForConsumed(route) {
	const request = route.request();
	await page.waitForFunction(key => window.handledPostResponses.includes(key),
		`${request.method()} ${new URL(request.url()).pathname}`);
}

test('manual save returns to page 3 with 50 rows and every applied filter, even after an editor reload', async () => {
	await openEditorFromList();
	assert.deepEqual(query(), filters);
	await page.reload();
	await page.waitForFunction(() => document.querySelector('input[placeholder="글 제목"]')?.value === '이동 검증 글 101');
	await title().fill('이동 검증 글 101 수정');
	await save().click();
	await waitForList();
	await page.getByRole('row').filter({ hasText: '이동 검증 글 101 수정' }).waitFor();
	assert.deepEqual(query(), filters);
	assert.deepEqual(listRequests().at(-1).query, { status: 'DRAFT', categoryId: '1', keyword: '이동', trash: 'false', page: '2', size: '50' });
	assert.equal(await page.getByPlaceholder('제목 검색').inputValue(), '이동');
	assert.equal(await page.getByRole('combobox', { name: '페이지당 표시 개수' }).innerText(), '50개씩');
	assert.equal(await page.locator('[aria-current="page"]').textContent().then(value => value.trim()), '3');
	await page.getByText('저장했습니다.', { exact: true }).waitFor();
});

test('unapplied search input cannot change the return context', async () => {
	await page.goto(listUrl(filters));
	await page.getByPlaceholder('제목 검색').fill('아직 조회하지 않은 검색어');
	await category().getByRole('combobox').click();
	await page.getByRole('option', { name: '일상', exact: true }).click();
	await page.getByRole('row').filter({ hasText: '이동 검증 글 101' }).click();
	await title().waitFor();
	assert.deepEqual(query(), filters);
	await save().click();
	await waitForList();
	assert.deepEqual(query(), filters);
	assert.equal(await page.getByPlaceholder('제목 검색').inputValue(), '이동');
	assert.equal(await category().getByRole('combobox').innerText(), '개발');
});

for (const returnQuery of ['', '?page=-1&size=999&status=WRONG&categoryId=-2&keyword=a&keyword=b']) {
	test(`direct editor entry returns to the default list (${returnQuery || 'no context'})`, async () => {
		await page.goto(`${baseUrl()}admin/posts/101${returnQuery}`);
		await title().waitFor();
		await save().click();
		await waitForList();
		assert.deepEqual(query(), {});
		assert.equal(listRequests().at(-1).query.page, '0');
		assert.equal(listRequests().at(-1).query.size, '20');
	});
}

for (const status of [409, 500]) {
	test(`failed save (${status}) keeps the editor, input and local backup`, async () => {
		await openEditorFromList();
		saveFailure = status;
		await title().fill('실패해도 남아야 하는 제목');
		await save().click();
		await page.locator('.admin-form-error').getByText('다른 곳에서 먼저 수정했습니다.', { exact: true }).waitFor();
		assert.equal(new URL(page.url()).pathname, '/admin/posts/101');
		assert.equal(await title().inputValue(), '실패해도 남아야 하는 제목');
		const draft = await page.evaluate(() => JSON.parse(localStorage.getItem('admin:post-draft:101')));
		assert.equal(draft.form.title, '실패해도 남아야 하는 제목');
	});
}

test('typing while a save is pending keeps unsaved input and a fresh backup; the next save returns', async () => {
	await openEditorFromList();
	holdSave = true;
	await title().fill('이동 저장 요청에 담긴 제목');
	const sent = page.waitForRequest(request => request.method() === 'PUT');
	await save().click(); await sent;
	await title().fill('이동 기다리는 동안 더 쓴 제목');
	await pendingSave();
	await page.locator('.admin-editor__saved').getByText(/저장 중 추가한 내용은 아직 저장되지 않았습니다/).waitFor();
	assert.equal(new URL(page.url()).pathname, '/admin/posts/101');
	assert.equal(await title().inputValue(), '이동 기다리는 동안 더 쓴 제목');
	assert.equal(posts.find(post => post.id === 101).title, '이동 저장 요청에 담긴 제목');
	const draft = await page.evaluate(() => JSON.parse(localStorage.getItem('admin:post-draft:101')));
	assert.equal(draft.form.title, '이동 기다리는 동안 더 쓴 제목');
	assert.equal(draft.baseUpdatedAt, '2026-10-11T10:01:00');
	holdSave = false;
	await save().click();
	await waitForList();
	assert.deepEqual(query(), filters);
	assert.equal(requests.filter(r => r.method === 'PUT').at(-1).body.updatedAt, '2026-10-11T10:01:00');
	assert.equal(await page.evaluate(() => localStorage.getItem('admin:post-draft:101')), null);
});

test('a delayed save cannot pull the user back after they have already left the editor', async () => {
	await openEditorFromList();
	holdSave = true;
	const sent = page.waitForRequest(request => request.method() === 'PUT');
	await save().click(); await sent;
	await page.getByRole('link', { name: '목록', exact: true }).click();
	await waitForList();
	await pendingSave();
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
	assert.deepEqual(query(), {});
});

for (const status of [200, 503]) {
	test(`a late create ${status} leaves the next new editor and its draft alone`, async () => {
		await observeResponseConsumption();
		await page.goto(listUrl());
		await openNewPost();
		await fillNewPost('먼저 저장한 글');
		const previous = await startCreate();
		assert.equal(previous.request().postDataJSON().title, '먼저 저장한 글');
		await page.getByRole('link', { name: '목록', exact: true }).click();
		await waitForList();
		await openNewPost();
		await page.getByRole('dialog', { name: '작성 중이던 내용이 있습니다', exact: true })
			.getByRole('button', { name: '버리기', exact: true }).click();
		await fillNewPost('다른 새 글 초안');
		await page.waitForFunction(() => JSON.parse(localStorage.getItem('admin:post-draft:new'))?.form.title === '다른 새 글 초안');
		const before = await draft('new');
		if (status === 200) {
			createdPost(previous);
			await ok(previous, newPostId);
		} else {
			await previous.fulfill({ status, json: { success: false, code: 'TEST_UNAVAILABLE', message: creationFailure } });
		}
		await waitForConsumed(previous);
		assert.equal(new URL(page.url()).pathname, '/admin/posts/new');
		assert.equal(await title().inputValue(), '다른 새 글 초안');
		assert.deepEqual(await draft('new'), before);
		assert.equal(await page.getByText(creationFailure, { exact: true }).count(), 0);
		assert.equal(await page.getByText('임시저장했습니다.', { exact: true }).count(), 0);
		assert.deepEqual(postWrites(), [postEndpoint]);
	});
}

for (const leaveAfterCreate of [false, true]) {
	test(`leaving a new publish during ${leaveAfterCreate ? 'its status read' : 'creation'} sends no publish request`, async () => {
		await observeResponseConsumption();
		await page.goto(listUrl());
		await openNewPost();
		await fillNewPost('발행 대기 중인 새 글');
		const previous = await startCreate('publish');
		const post = createdPost(previous);
		let pendingRead;
		if (leaveAfterCreate) {
			const read = Promise.withResolvers();
			createdPostRead = read;
			await ok(previous, newPostId);
			pendingRead = await read.promise;
			await page.waitForURL(`**${newPostPath}`);
		}
		await page.goBack();
		await waitForList();
		if (pendingRead) {
			await ok(pendingRead, post);
		} else {
			await ok(previous, newPostId);
		}
		await waitForConsumed(pendingRead ?? previous);
		assert.equal(new URL(page.url()).pathname, '/admin/posts');
		assert.deepEqual(postWrites(), [postEndpoint]);
		assert.equal(await page.getByText('발행했습니다.', { exact: true }).count(), 0);
	});
}

for (const keepTyping of [false, true]) {
	test(`creating a draft opens its editor and ${keepTyping ? 'keeps additional input' : 'clears the saved backup'}`, async () => {
		await page.goto(`${baseUrl()}admin/posts/new`);
		await fillNewPost('서버에 저장한 제목');
		const pending = await startCreate();
		if (keepTyping) {
			await title().fill('응답 전에 추가한 제목');
		}
		const post = createdPost(pending);
		await ok(pending, newPostId);
		await page.waitForURL(`**${newPostPath}`);
		await page.getByText('임시저장했습니다.', { exact: true }).waitFor();
		assert.equal(post.title, '서버에 저장한 제목');
		assert.equal(await title().inputValue(), keepTyping ? '응답 전에 추가한 제목' : post.title);
		assert.equal(await draft('new'), null);
		assert.equal((await draft(newPostId))?.form.title, keepTyping ? '응답 전에 추가한 제목' : undefined);
		assert.deepEqual(postWrites(), [postEndpoint]);
	});
}

test('publishing a new post still creates it, then publishes that exact post', async () => {
	await page.goto(`${baseUrl()}admin/posts/new`);
	await fillNewPost('발행할 새 글');
	const pending = await startCreate('publish');
	createdPost(pending);
	await ok(pending, newPostId);
	await page.waitForURL(`**${newPostPath}`);
	await page.getByRole('button', { name: '내리기', exact: true }).waitFor();
	assert.equal(await title().inputValue(), '발행할 새 글');
	assert.deepEqual(postWrites(), [postEndpoint, `${postEndpoint}/${newPostId}/publish`]);
});

test('changing a title out of the filter returns to the last valid page and fetches it', async () => {
	await openEditorFromList();
	await title().fill('검색 조건에서 빠진 글');
	await save().click();
	await page.waitForURL(url => url.pathname === '/admin/posts' && url.searchParams.get('page') === '2');
	await page.getByRole('row').filter({ hasText: '이동 검증 글 100' }).waitFor();
	assert.deepEqual(query(), { ...filters, page: '2' });
	assert.deepEqual(listRequests().slice(-2).map(request => request.query.page), ['2', '1']);
});

test('an empty result returns to page 1 without dropping the filters or looping requests', async () => {
	await openEditorFromList();
	posts = posts.filter(post => post.id === 101);
	await title().fill('검색 조건에서 빠진 마지막 글');
	await save().click();
	await page.waitForURL(url => url.pathname === '/admin/posts' && !url.searchParams.has('page'));
	await page.getByText('조회조건에 맞는 글이 없습니다.', { exact: true }).waitFor();
	const { page: ignored, ...expected } = filters;
	assert.equal(ignored, '3');
	assert.deepEqual(query(), expected);
	assert.deepEqual(listRequests().map(request => request.query.page), ['2', '2', '0']);
});

test('new searches and page size changes reset the page; back and forward restore each result', async () => {
	await page.goto(listUrl(filters));
	await page.getByRole('row').filter({ hasText: '이동 검증 글 101' }).waitFor();
	await page.getByRole('combobox', { name: '페이지당 표시 개수' }).click();
	await page.getByRole('option', { name: '10개씩', exact: true }).click();
	await page.waitForURL(url => url.searchParams.get('size') === '10' && !url.searchParams.has('page'));
	await page.getByRole('button', { name: '다음 페이지', exact: true }).click();
	await page.waitForURL(url => url.searchParams.get('page') === '2');
	await page.getByPlaceholder('제목 검색').fill('이동 검증 글 101');
	await page.getByRole('button', { name: '조회', exact: true }).click();
	await page.waitForURL(url => url.searchParams.get('keyword') === '이동 검증 글 101' && !url.searchParams.has('page'));
	await page.goBack();
	await page.getByRole('row').filter({ hasText: '이동 검증 글 11' }).waitFor();
	assert.equal(await page.getByPlaceholder('제목 검색').inputValue(), '이동');
	assert.equal(query().page, '2');
	await page.goForward();
	await page.getByRole('row').filter({ hasText: '이동 검증 글 101' }).waitFor();
	assert.equal(await page.getByPlaceholder('제목 검색').inputValue(), '이동 검증 글 101');
	assert.equal(query().page, undefined);
});

test('back to a failed search cannot use the previous search totals or page buttons', async () => {
	const a = { keyword: '목록 A', categoryId: '1', status: 'DRAFT' };
	const b = { keyword: '목록 B', categoryId: '2', status: 'PUBLISHED' };
	posts = posts.slice(0, 23).map((post, index) => index === 0
		? { ...post, title: '목록 A 단독' }
		: { ...post, title: `목록 B ${index}`, categoryId: 2, categoryName: '일상', status: 'PUBLISHED' });
	const keyword = page.getByPlaceholder('제목 검색');
	const statuses = page.getByRole('group', { name: '상태' });
	const total = page.locator('.admin-toolbar__total');
	const pages = page.getByRole('navigation', { name: '페이지 이동' });
	const next = pages.getByRole('button', { name: '다음 페이지' });
	await page.goto(listUrl(a));
	await page.getByRole('link', { name: '목록 A 단독 편집' }).waitFor();
	await keyword.fill(b.keyword);
	await category().getByRole('combobox').click();
	await page.getByRole('option', { name: '일상', exact: true }).click();
	await statuses.getByRole('button', { name: /^발행/ }).click();
	await page.getByRole('button', { name: '조회', exact: true }).click();
	await page.getByRole('link', { name: '목록 B 1 편집', exact: true }).waitFor();
	assert.equal((await total.innerText()).trim(), '전체 22건');
	assert.equal(await next.isEnabled(), true);

	const request = await holdListRequestDuring(() => page.goBack());
	await page.locator('.admin-grid__skeleton').waitFor();
	assert.deepEqual(query(), a);
	assert.equal(await keyword.inputValue(), a.keyword);
	assert.equal((await category().getByRole('combobox').innerText()).trim(), '개발');
	assert.equal(await statuses.getByRole('button', { name: /^임시저장/ }).getAttribute('aria-pressed'), 'true');
	assert.equal(await total.count(), 0);
	assert.equal(await pages.count(), 0);
	assert.equal(await statuses.getByRole('button', { name: '발행 22', exact: true }).count(), 0);

	await request.fulfill({ status: 503, json: { success: false, code: 'UNAVAILABLE', message: '목록 조회 실패' } });
	await page.getByText('글 목록을 불러오지 못했습니다.', { exact: true }).waitFor();
	assert.equal(await page.locator('.admin-post__edit-link').count(), 0);
	assert.equal(await total.count(), 0);
	assert.equal(await next.count(), 0);
	await page.getByRole('button', { name: '다시 시도', exact: true }).click();
	await page.getByRole('link', { name: '목록 A 단독 편집' }).waitFor();
	assert.deepEqual(query(), a);
	assert.equal((await total.innerText()).trim(), '전체 1건');
	assert.equal(await pages.count(), 0);
	assert.equal(await statuses.getByRole('button', { name: '임시저장 1', exact: true }).count(), 1);
	assert.deepEqual(listRequests().map(r => r.query), [a, b, a, a].map(filter =>
		({ ...filter, page: '0', size: '20', trash: 'false' })));
});

test('a failed page change in the same search retains its known counts and pages', async () => {
	await page.goto(listUrl({ keyword: '이동' }));
	await page.getByRole('link', { name: '이동 검증 글 1 편집', exact: true }).waitFor();
	const pages = page.getByRole('navigation', { name: '페이지 이동' });
	const request = await holdListRequestDuring(() => pages.getByRole('button', { name: '다음 페이지' }).click());
	assert.equal((await page.locator('.admin-toolbar__total').innerText()).trim(), '전체 101건');
	assert.equal((await pages.locator('[aria-current="page"]').innerText()).trim(), '2');
	await request.fulfill({ status: 503, json: { success: false, code: 'UNAVAILABLE', message: '목록 조회 실패' } });
	await page.getByText('글 목록을 불러오지 못했습니다.', { exact: true }).waitFor();
	assert.equal(await pages.getByRole('button', { name: '이전 페이지' }).isEnabled(), true);
	await page.getByRole('button', { name: '다시 시도', exact: true }).click();
	await page.getByRole('link', { name: '이동 검증 글 21 편집', exact: true }).waitFor();
	assert.deepEqual(query(), { keyword: '이동', page: '2' });
	assert.deepEqual(listRequests().map(r => r.query.page), ['0', '1', '1']);
});

test('publishing still saves then changes status while keeping the editor open', async () => {
	await openEditorFromList();
	await title().fill('발행할 제목');
	await page.getByRole('button', { name: '발행', exact: true }).click();
	const dialog = page.getByRole('dialog');
	await dialog.getByRole('button', { name: '확인', exact: true }).click();
	await dialog.waitFor({ state: 'hidden' });
	await page.getByRole('button', { name: '내리기', exact: true }).waitFor();
	assert.equal(new URL(page.url()).pathname, '/admin/posts/101');
	assert.deepEqual(requests.filter(r => ['PUT', 'POST'].includes(r.method)).map(r => r.path),
		['/api/v1/admin/blog/posts/101', '/api/v1/admin/blog/posts/101/publish']);
});

for (const mobile of [false, true]) {
	test(`category shows exactly one all option and can clear a selection (${mobile ? 'mobile' : 'desktop'})`, async () => {
		if (mobile) {
			await page.setViewportSize({ width: 420, height: 900 });
		}
		await page.goto(listUrl());
		if (mobile) {
			await page.getByRole('button', { name: /^펼치기/ }).click();
			const select = category().locator('select');
			await select.locator('option').filter({ hasText: /^일상$/ }).waitFor({ state: 'attached' });
			assert.deepEqual(await select.locator('option').allTextContents().then(labels => labels.map(s => s.trim())), ['전체', '개발', '일상']);
			await select.selectOption('1');
			await select.selectOption('');
		} else {
			const combo = category().getByRole('combobox');
			await combo.click();
			await page.getByRole('option', { name: '일상', exact: true }).waitFor();
			assert.deepEqual(await page.getByRole('option').allTextContents().then(labels => labels.map(s => s.trim())), ['전체', '개발', '일상']);
			await page.getByRole('option', { name: '개발', exact: true }).click();
			await combo.click();
			await page.getByRole('option', { name: '전체', exact: true }).click();
		}
		await page.getByRole('button', { name: '조회', exact: true }).click();
		assert.equal(query().categoryId, undefined);
	});
}
