import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 방명록은 목록을 캐시하지 않아서 앞뒤 이동으로 돌아오면 스켈레톤 세 줄부터 그린다.
// 읽던 자리가 그 높이에 잘리지 않고 같은 글로 돌아오는지, 알림으로 여는 글은 전처럼 바로 그 글로 가는지 본다.
let server, browser, page, errors, member, notices, listRequests, holdList, heldLists, listWaiters;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
/** 머리글에 가리지 않게 해시 대상을 내려 세우는 거리. scrollToHash 의 SCROLL_OFFSET 과 같다 */
const HASH_OFFSET = 88;
const entry = id => ({
	id, nickname: `손님${id}`, writtenByAdmin: false, secret: false, readable: true, mine: false, edited: false,
	hiddenByAdmin: false, reportedByMe: false, createdAt: '2026-10-17T21:30:00',
	content: `방명록 인사 ${id}. 앞뒤 이동 뒤에도 읽던 글로 돌아오는지 확인하려고 두 줄 남짓 쓴 합성 인사입니다.`,
	reply: { nickname: '운영자', content: `답글 ${id}. 운영자 답글도 높이를 차지합니다.`, repliedAt: '2026-10-18T09:00:00' },
});
/** 서버는 0부터 센다. 0쪽은 110~101번, 1쪽(화면 2쪽)은 100~91번이다 */
const pageOf = (index, count = 10) => ({
	items: Array.from({ length: count }, (_, offset) => entry(110 - index * 10 - offset)),
	page: index, size: 10, totalElements: count === 0 ? 0 : 20, totalPages: count === 0 ? 0 : 2, maxLength: 500,
});
const listFor = query => pageOf(query.entry === '98' || query.page === '1' ? 1 : 0);

before(async () => {
	server = await createServer({
		root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		cacheDir: 'node_modules/.vite-guestbook-history-restore', plugins: [vue()],
		server: { host: '127.0.0.1', port: 0 },
	});
	await server.listen();
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });
beforeEach(async () => {
	errors = []; member = null; notices = []; listRequests = []; holdList = false; heldLists = []; listWaiters = [];
	page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
	page.setDefaultTimeout(10000);
	page.on('pageerror', error => errors.push(error.message));
	const origin = new URL(server.resolvedUrls.local[0]).origin;
	await page.route('**/*', route => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin !== origin) {
			return route.abort('blockedbyclient');
		}
		if (!url.pathname.startsWith('/api/')) {
			return route.continue();
		}
		if (url.pathname === '/api/v1/blog/guestbook' && request.method() === 'GET') {
			const query = Object.fromEntries(url.searchParams);
			listRequests.push(query);
			if (holdList) {
				heldLists.push(route);
				listWaiters.shift()?.(route);
				return undefined;
			}
			return ok(route, listFor(query));
		}
		if (url.pathname === '/api/v1/auth/me') {
			return ok(route, member);
		}
		if (url.pathname.endsWith('/csrf')) {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'test' });
		}
		if (url.pathname.endsWith('/notifications/unread-count')) {
			return ok(route, notices.filter(item => item.unread).length);
		}
		if (url.pathname.endsWith('/notifications')) {
			return ok(route, notices);
		}
		return ok(route, null);
	});
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });

const origin = () => new URL(server.resolvedUrls.local[0]).origin;
const listSkeleton = () => page.locator('.guestbook__skeleton');

/**
 * 붙잡아 둔 목록 요청을 하나 꺼낸다. 요청이 끝내 안 나가면 시험이 CI 한도까지 멈춰 서지 않고 그 사실이
 * 실패 사유로 남게 시간 제한을 둔다. 제한이 지나면 기다리던 자리를 치워 다음 요청을 가로채지 않는다.
 */
function nextHeldList() {
	if (heldLists.length > 0) {
		return Promise.resolve(heldLists.shift());
	}
	return new Promise((resolve, reject) => {
		const waiter = route => {
			clearTimeout(timer);
			heldLists.splice(heldLists.indexOf(route), 1);
			resolve(route);
		};
		const timer = setTimeout(() => {
			const index = listWaiters.indexOf(waiter);
			if (index >= 0) {
				listWaiters.splice(index, 1);
			}
			reject(new Error('방명록 목록 요청이 나가지 않았습니다'));
		}, 10000);
		listWaiters.push(waiter);
	});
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
	const firstVisible = [...document.querySelectorAll('.guestbook-entry')]
		.find(element => element.getBoundingClientRect().bottom > headerBottom + 1);
	const focused = document.activeElement;
	return {
		path: location.pathname + location.search + location.hash,
		y: Math.round(scrollY),
		maxY: Math.round(document.documentElement.scrollHeight - innerHeight),
		focus: focused === document.body ? 'BODY' : `${focused?.tagName}:${focused?.getAttribute('href') ?? focused?.textContent.trim()}`,
		firstVisibleEntry: firstVisible?.id ?? null,
		headerBottom: Math.round(headerBottom),
	};
});
const entryTop = id => page.evaluate(id => Math.round(document.getElementById(`guestbook-${id}`).getBoundingClientRect().top), id);

async function navigate(path) {
	await page.evaluate(async target => {
		const { default: router } = await import('/src/app/router/index.js');
		await router.push(target);
	}, path);
}

/** 개인정보처리방침에서 앱 안 이동으로 방명록에 들어와 첫 쪽이 다 그려질 때까지 */
async function openGuestbook() {
	await page.goto(`${origin()}/privacy`);
	await page.waitForFunction(() => document.title.startsWith('개인정보 처리방침'));
	await navigate('/guestbook');
	await page.waitForURL(`${origin()}/guestbook`);
	await page.locator('#guestbook-101').waitFor();
	await settle();
}

/** 고른 글이 머리글 바로 아래에 오도록 읽던 자리를 만든다 */
async function readEntry(id) {
	await page.evaluate(id => {
		const headerBottom = Math.max(document.querySelector('.blog-header')?.getBoundingClientRect().bottom ?? 0, 0);
		const top = document.getElementById(`guestbook-${id}`).getBoundingClientRect().top + scrollY - headerBottom - 24;
		scrollTo({ top, behavior: 'instant' });
	}, id);
	await settle();
	const saved = await snapshot();
	assert.ok(saved.y < saved.maxY, `읽던 자리가 문서 끝에 잘리지 않았다: ${saved.y} / ${saved.maxY}`);
	assert.equal(saved.firstVisibleEntry, `guestbook-${id + 1}`, '읽던 글 바로 위 글의 끝자락이 머리글 아래에 걸쳐 있다');
	return { ...saved, entryId: id, entryTop: await entryTop(id) };
}

/**
 * 앱 안 이동으로 개인정보처리방침에 간다. 푸터 링크를 누르면 Playwright 가 링크가 보이게 화면부터 내려서,
 * 읽던 자리가 아니라 내려간 자리가 저장된다.
 */
async function leave() {
	await navigate('/privacy');
	await page.waitForURL(`${origin()}/privacy`);
	await settle();
}

/** 목록을 붙잡아 둔 채 방명록으로 돌아와 스켈레톤만 있는 상태까지 */
async function returnWithHeldList(move, path = '/guestbook') {
	holdList = true;
	await move();
	await page.waitForURL(`${origin()}${path}`);
	await listSkeleton().waitFor();
	// 먼저 도착한 요청은 처리기가 쌓아 두므로, 스켈레톤을 본 뒤에 꺼내도 놓치지 않는다
	const route = await nextHeldList();
	await settle();
	return route;
}

async function assertRestored(saved, waiting) {
	await page.locator(`#guestbook-${saved.entryId}`).waitFor();
	await settle();
	const restored = await snapshot();
	assert.equal(restored.path, saved.path);
	assert.ok(Math.abs(restored.y - saved.y) <= 1, `같은 좌표: ${saved.y} → ${restored.y}`);
	const top = await entryTop(saved.entryId);
	assert.ok(Math.abs(top - saved.entryTop) <= 1, `같은 글 위치: ${saved.entryTop} → ${top}`);
	assert.equal(restored.firstVisibleEntry, saved.firstVisibleEntry);
	assert.equal(restored.focus, waiting.focus, '목록이 와서 돌려놓아도 초점은 그대로다');
}

for (const width of [1280, 390]) {
	test(`${width}px back to the guestbook returns to the entry being read after the list arrives`, async () => {
		await page.setViewportSize({ width, height: 900 });
		await openGuestbook();
		const saved = await readEntry(103);
		await leave();

		const route = await returnWithHeldList(() => page.goBack());
		const waiting = await snapshot();
		assert.ok(waiting.y < saved.y, `목록이 오기 전에는 스켈레톤 높이로 잘린다: ${saved.y} → ${waiting.y}`);
		await ok(route, pageOf(0));
		await assertRestored(saved, waiting);
	});

	test(`${width}px forward to the guestbook returns to the entry being read after the list arrives`, async () => {
		await page.setViewportSize({ width, height: 900 });
		await openGuestbook();
		const saved = await readEntry(103);
		await page.goBack();
		await page.waitForURL(`${origin()}/privacy`);
		await settle();

		const route = await returnWithHeldList(() => page.goForward());
		const waiting = await snapshot();
		assert.ok(waiting.y < saved.y);
		await ok(route, pageOf(0));
		await assertRestored(saved, waiting);
	});
}

test('a position above the list is restored at once without waiting for the entries', async () => {
	await page.setViewportSize({ width: 1280, height: 500 });
	await openGuestbook();
	const listTop = await page.evaluate(() => document.querySelector('.guestbook__list').getBoundingClientRect().top + scrollY);
	const above = Math.round(listTop - HASH_OFFSET - 40);
	assert.ok(above > 0, `목록 위에 읽을 자리가 있다: ${above}`);
	await page.evaluate(top => scrollTo({ top, behavior: 'instant' }), above);
	await settle();
	await page.goBack();
	await page.waitForURL(`${origin()}/privacy`);
	await settle();

	const route = await returnWithHeldList(() => page.goForward());
	assert.equal((await snapshot()).y, above, '목록을 기다리는 동안에도 그 위의 자리는 그대로 돌아온다');
	await ok(route, pageOf(0));
	await page.locator('#guestbook-101').waitFor();
	await settle();
	assert.equal((await snapshot()).y, above);
});

for (const [input, move] of [
	['the wheel', async () => { await page.mouse.move(400, 300); await page.mouse.wheel(0, 120); }],
	['PageDown', () => page.keyboard.press('PageDown')],
]) {
	test(`a reader who scrolls with ${input} before the list arrives keeps their own position`, async () => {
		await page.setViewportSize({ width: 1280, height: 500 });
		await openGuestbook();
		await readEntry(103);
		await page.goBack();
		await page.waitForURL(`${origin()}/privacy`);
		await settle();

		const route = await returnWithHeldList(() => page.goForward());
		const waiting = (await snapshot()).y;
		await move();
		await settle();
		const chosen = (await snapshot()).y;
		assert.ok(chosen > waiting, `사용자가 직접 움직였다: ${waiting} → ${chosen}`);
		await ok(route, pageOf(0));
		await page.locator('#guestbook-101').waitFor();
		await settle();
		assert.equal((await snapshot()).y, chosen, '목록이 늦게 와도 사용자가 고른 자리를 덮지 않는다');
	});
}

test('a modifier key alone does not cancel the return to the entry being read', async () => {
	await openGuestbook();
	const saved = await readEntry(103);
	await page.goBack();
	await page.waitForURL(`${origin()}/privacy`);
	await settle();

	const route = await returnWithHeldList(() => page.goForward());
	const waiting = await snapshot();
	await page.keyboard.press('Shift');
	await settle();
	assert.equal((await snapshot()).y, waiting.y, 'Shift 만으로는 화면이 움직이지 않는다');
	await ok(route, pageOf(0));
	await assertRestored(saved, waiting);
});

test('leaving again before the list arrives leaves no late scroll on the next page', async () => {
	await openGuestbook();
	await readEntry(103);
	await page.goBack();
	await page.waitForURL(`${origin()}/privacy`);
	await settle();

	const route = await returnWithHeldList(() => page.goForward());
	await page.goBack();
	await page.waitForURL(`${origin()}/privacy`);
	await settle();
	const privacy = await snapshot();
	await ok(route, pageOf(0));
	await settle();
	const after = await snapshot();
	assert.equal(after.path, '/privacy');
	assert.equal(after.y, privacy.y, '떠난 방명록의 늦은 목록이 다음 화면 위치를 옮기지 않는다');
});

for (const [name, respond, visible] of [
	['an empty guestbook', route => ok(route, pageOf(0, 0)), page => page.locator('.guestbook__empty')],
	['a failed list request', route => route.fulfill({ status: 503, json: { success: false, message: '잠시 실패' } }),
		page => page.getByRole('alert').filter({ hasText: '방명록을 불러오지 못했습니다.' })],
]) {
	test(`${name} ends the wait and restores as close as the shorter page allows`, async () => {
		await page.setViewportSize({ width: 1280, height: 500 });
		await openGuestbook();
		const saved = await readEntry(103);
		await page.goBack();
		await page.waitForURL(`${origin()}/privacy`);
		await settle();

		const route = await returnWithHeldList(() => page.goForward());
		const waiting = await snapshot();
		await respond(route);
		await visible(page).waitFor();
		await settle();
		const restored = await snapshot();
		assert.equal(await listSkeleton().count(), 0);
		assert.ok(restored.y > waiting.y, `대기가 끝나 복원을 시도했다: ${waiting.y} → ${restored.y}`);
		assert.equal(restored.y, Math.min(saved.y, restored.maxY), '남은 높이 안에서 가장 가까운 자리');
		assert.equal(restored.focus, waiting.focus);
	});
}

/** 회원이 답글 알림을 눌러 2쪽의 98번 글로 들어오기까지 */
async function openReplyNotification() {
	member = { id: 7, nickname: '테스터', role: 'ROLE_USER' };
	notices = [{ id: 1, type: 'GUESTBOOK_REPLIED', actorNickname: '운영자', postId: null, postTitle: null, commentId: null,
		guestbookEntryId: 98, preview: '답글 98', createdAt: '2026-10-18T09:00:00', unread: true }];
	await page.goto(`${origin()}/privacy`);
	await page.locator('.notification-bell__trigger').click();
	await page.locator('button.notification-bell__item').first().click();
	await page.waitForURL(`${origin()}/guestbook?page=2#guestbook-98`);
	await page.locator('#guestbook-98.guestbook-entry--target').waitFor();
	await settle();
}

test('a reply notification still lands its entry under the header on arrival', async () => {
	await openReplyNotification();
	const top = await entryTop(98);
	assert.ok(Math.abs(top - HASH_OFFSET) <= 1, `새로 연 알림 글은 기다림 없이 그 글로 간다: ${top}`);
	assert.equal(listRequests[0].entry, '98');
});

test('coming back to a notification address restores the reader\'s own place instead of the entry', async () => {
	await openReplyNotification();
	const saved = await readEntry(94);
	await leave();

	const route = await returnWithHeldList(() => page.goBack(), '/guestbook?page=2#guestbook-98');
	const waiting = await snapshot();
	await ok(route, pageOf(1));
	await page.locator('#guestbook-94').waitFor();
	await settle();
	const restored = await snapshot();
	assert.ok(Math.abs(restored.y - saved.y) <= 1, `해시 글이 아니라 읽던 자리로: ${saved.y} → ${restored.y}`);
	assert.ok(Math.abs(await entryTop(98) - HASH_OFFSET) > 1, '알림 글 위치로 다시 맞추지 않는다');
	assert.equal(restored.focus, waiting.focus);
});
