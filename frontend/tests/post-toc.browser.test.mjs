import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';
let server, browser, page, errors, postContent, cacheDir;
const paragraphs = Array(17).fill('목차 이동을 확인하기 위한 충분히 긴 본문입니다.');
const content = ['## 첫 번째 제목', ...paragraphs, '## 두 번째 제목', ...paragraphs,
	'## 세 번째 제목', ...paragraphs, '<details>', '<summary>## 접힌 제목</summary>', '',
	'## 접힌 안쪽 제목', ...paragraphs, '</details>', ...paragraphs].join('\n\n');
const base = () => `${server.resolvedUrls.local[0]}posts/1?source=toc`;
const link = index => page.locator('.post-toc__link').nth(index - 1);
const arrived = id => page.waitForFunction(target => {
	const element = document.getElementById(`section-${target}`);
	return element && Math.abs(element.getBoundingClientRect().top - 88) < 2;
}, id).catch(async error => {
	console.log('scroll diagnostic', await page.evaluate(() => ({ url: location.href, scrollY, tops: [...document.querySelectorAll('.post-body__heading')].map(el => [el.id, el.getBoundingClientRect().top]), calls: window.scrollCalls, positions: window.positions.slice(-8) })));
	throw error;
});
before(async () => {
	cacheDir = await mkdtemp(join(tmpdir(), 'blog-toc-test-'));
	server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, cacheDir,
		plugins: [vue()], server: { host: '127.0.0.1', port: 0 } });
	await server.listen();
	browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); await rm(cacheDir, { recursive: true, force: true }); });
beforeEach(async () => {
	errors = [];
	postContent = content;
	page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'no-preference' });
	page.setDefaultTimeout(7000); page.on('pageerror', error => errors.push(error.message));
	await page.addInitScript(() => {
		window.positions = []; window.scrollCalls = []; window.tocClicks = [];
		const original = window.scrollTo;
		window.scrollTo = function(...args) { window.scrollCalls.push(args[0]); return original.apply(this, args); };
		addEventListener('scroll', () => window.positions.push(scrollY));
		addEventListener('click', event => {
			if (event.target.closest('.post-toc')) {
				window.tocClicks.push({ hash: event.target.closest('a')?.hash, y: scrollY });
			}
		}, true);
	});
	await page.route('**/api/v1/**', route => {
		const path = new URL(route.request().url()).pathname;
		let data = null;
		if (/\/posts\/\d+$/.test(path)) {
			data = { id: 1, categoryId: 1, categoryName: '기록', title: '목차 이동', excerpt: '요약', content: postContent, publishedAt: '2026-10-15T00:00:00', views: 1 };
		} else if (path.endsWith('/comments')) {
			data = { total: 0, items: [], hasNext: false };
		} else if (path.endsWith('/related')) {
			data = [];
		}
		return route.fulfill({ json: { success: true, data } });
	});
});
afterEach(async () => { await page?.close(); assert.deepEqual(errors, []); });
async function open(hash = '') { await page.goto(base() + hash); await link(3).waitFor(); }
async function resetSamples() { await page.evaluate(() => { window.positions = [scrollY]; window.scrollCalls = []; }); }
async function assertAnchor(id) {
	assert.equal(new URL(page.url()).hash, `#section-${id}`);
	assert.equal(new URL(page.url()).searchParams.get('source'), 'toc');
	await page.waitForFunction(target => document.querySelector(`.post-toc__link[href$="#section-${target}"]`)?.getAttribute('aria-current') === 'location', id);
}
test('TOC click moves through intermediate positions and preserves URL and 88px offset', async () => {
	await open(); await resetSamples(); await link(3).click(); await arrived(3); await assertAnchor(3);
	const positions = await page.evaluate(() => window.positions);
	const destination = await page.evaluate(() => scrollY);
	assert.ok(positions.some(y => y > 10 && y < destination - 10), 'smooth movement has intermediate positions');
	assert.equal(await link(3).getAttribute('href'), '/posts/1?source=toc#section-3');
});
test('upward navigation, same link reselection and keyboard activation work', async () => {
	await open(); await link(3).click(); await arrived(3);
	await link(1).focus(); await page.keyboard.press('Enter'); await arrived(1); await assertAnchor(1);
	await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
	await link(1).click(); await arrived(1);
});
for (const delayedFonts of [false, true]) test(`last of rapidly selected links wins${delayedFonts ? ' when fonts finish during the second press' : ''}`, async () => {
	await open();
	await page.waitForFunction(() => document.fonts.status === 'loaded');
	// 첫 스크롤에 목차 자체가 움직이면 down/up 대상이 달라져 클릭이 전달되지 않는다.
	// 고정 위치에서 실제 마우스로 연속 클릭하되 본문 smooth scroll은 그대로 검사한다.
	await page.locator('.post-aside__sticky').evaluate(element => {
		scrollTo({ top: scrollY + element.getBoundingClientRect().top - 88, behavior: 'instant' });
	});
	await page.waitForFunction(() => Math.abs(document.querySelector('.post-aside__sticky').getBoundingClientRect().top - 88) < 1);
	await resetSamples();
	const startY = await page.evaluate(() => scrollY);
	if (delayedFonts) {
		await page.evaluate(() => {
			let release;
			Object.defineProperty(document, 'fonts', { configurable: true,
				value: { status: 'loading', ready: new Promise(resolve => { release = resolve; }) } });
			document.querySelectorAll('.post-toc__link')[1].addEventListener('pointerdown', () => release(), { once: true });
		});
	}
	await link(3).click();
	await page.waitForURL(url => url.hash === '#section-3');
	await link(2).click({ delay: delayedFonts ? 100 : 0 });
	await arrived(2); await assertAnchor(2);
	const clicks = await page.evaluate(() => window.tocClicks);
	assert.deepEqual(clicks.map(click => click.hash), ['#section-3', '#section-2']);
	if (delayedFonts) {
		const firstDestination = await page.evaluate(() => window.scrollCalls.find(call => call?.behavior === 'smooth').top);
		assert.ok(clicks[1].y > startY && clicks[1].y < firstDestination - 10,
			'the second click is delivered while the first smooth scroll is still moving');
	}
});
test('reduced motion reaches the same heading without smooth animation', async () => {
	await page.emulateMedia({ reducedMotion: 'reduce' }); await open(); await resetSamples();
	await link(3).click(); await arrived(3);
	const calls = await page.evaluate(() => window.scrollCalls);
	assert.ok(calls.some(call => call?.behavior === 'instant'));
	assert.equal(calls.some(call => call?.behavior === 'smooth'), false);
});
test('direct hash, reload, back and forward retain expected locations', async () => {
	await open('#section-2'); await arrived(2); await page.reload(); await arrived(2);
	await link(3).click(); await arrived(3);
	await page.goBack(); await arrived(2); await assertAnchor(2);
	await page.goForward(); await arrived(3); await assertAnchor(3);
});
test('heading toggle remains closed on its own link; inner hash reveals its parent', async () => {
	await open(); await link(4).click(); await arrived(4);
	assert.equal(await page.locator('#section-4').evaluate(el => el.open), false);
	await page.evaluate(async () => {
		const router = (await import('/src/app/router/index.js')).default;
		await router.push({ path: '/posts/1', query: { source: 'toc' }, hash: '#section-5' });
	});
	await arrived(5); assert.equal(await page.locator('#section-4').evaluate(el => el.open), true);
});
test('modified click keeps the link available to open in another tab', async () => {
	await open();
	const result = await link(3).evaluate(el => {
		let routerPrevented;
		const observe = event => { routerPrevented = event.defaultPrevented; event.preventDefault(); };
		document.addEventListener('click', observe, { once: true });
		el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
		return routerPrevented;
	});
	assert.equal(result, false); assert.equal(new URL(page.url()).hash, '');
});

test('posts without headings retain the same desktop column and reserved ad space', async () => {
	await open();
	const withToc = await page.locator('.post-shell__column').boundingBox();
	const asideWithToc = await page.locator('.post-aside').boundingBox();
	if (process.env.BLOG_TOC_SCREENSHOTS) {
		await page.screenshot({ path: `${process.env.BLOG_TOC_SCREENSHOTS}/with-toc.png` });
	}
	postContent = paragraphs.join('\n\n');
	await page.reload(); await page.locator('.post-body').waitFor();
	assert.equal(await page.locator('.post-toc').count(), 0);
	const withoutToc = await page.locator('.post-shell__column').boundingBox();
	const asideWithoutToc = await page.locator('.post-aside').boundingBox();
	assert.equal(withoutToc.width, withToc.width);
	assert.equal(asideWithoutToc.width, asideWithToc.width);
	assert.equal(asideWithoutToc.x, asideWithToc.x);
	assert.ok(asideWithoutToc.width > 0);
	assert.ok(asideWithoutToc.x > withoutToc.x + withoutToc.width);
	assert.equal(await page.locator('.post-aside').getAttribute('aria-hidden'), 'true');
	assert.equal(await page.locator('.post-aside .ad-card').count(), 0);
	if (process.env.BLOG_TOC_SCREENSHOTS) {
		await page.screenshot({ path: `${process.env.BLOG_TOC_SCREENSHOTS}/without-toc.png` });
	}
});

test('narrow screens keep their full-width content without an empty side column', async () => {
	postContent = paragraphs.join('\n\n');
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(base()); await page.locator('.post-body').waitFor();
	assert.equal(await page.locator('.post-aside').isVisible(), false);
	const column = await page.locator('.post-shell__column').boundingBox();
	const layout = await page.locator('.post-shell__layout').boundingBox();
	assert.equal(column.width, layout.width);
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
});

test('an unavailable font cannot keep a heading navigation pending indefinitely', async () => {
	await open();
	await page.evaluate(() => Object.defineProperty(document, 'fonts', {
		configurable: true, value: { status: 'loading', ready: new Promise(() => {}) },
	}));
	await link(3).click(); await arrived(3); await assertAnchor(3);
});

async function openWithHeldBody(hash) {
	const delivery = Promise.withResolvers();
	await page.route('**/api/v1/blog/posts/1', route => delivery.resolve(route), { times: 1 });
	await page.clock.install();
	await page.goto(base() + hash);
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error('The post GET did not reach its handler')), 7000);
	});
	const route = await Promise.race([delivery.promise, timeout]).finally(() => clearTimeout(timer));
	await page.locator('.post-article--skeleton').waitFor();
	// 이전 DOM 대기 한도보다 늦게 본문을 전달한다. 스크롤 성공/실패는 해제 조건에 쓰지 않는다.
	await page.clock.runFor(2200);
	return route;
}

test('a cold section link still reaches the right duplicate heading after the body arrives', async () => {
	postContent = ['## 같은 제목', ...paragraphs, '## 같은 제목', '둘째 절의 본문', ...paragraphs].join('\n\n');
	await page.emulateMedia({ reducedMotion: 'reduce' });
	const route = await openWithHeldBody('#section-2');
	await route.fallback();
	await arrived(2);
	await assertAnchor(2);
	assert.equal(await page.locator('#section-2').evaluate(h => h.nextElementSibling.textContent), '둘째 절의 본문');
});

test('scrolling before a cold section arrives keeps the reader’s chosen position', async () => {
	const route = await openWithHeldBody('#section-2');
	await page.mouse.wheel(0, 280);
	await page.waitForFunction(() => scrollY > 0);
	const calls = await page.evaluate(() => window.scrollCalls.length);
	await route.fallback();
	await page.locator('#section-2').waitFor({ state: 'attached' });
	await page.clock.runFor(2500);
	assert.equal(await page.evaluate(() => window.scrollCalls.length), calls);
	assert.equal(new URL(page.url()).hash, '#section-2');
});

test('another post’s section keeps its position when the previous cold body arrives', async () => {
	await page.route('**/api/v1/blog/posts/2', route => route.fulfill({ json: { success: true, data: {
		id: 2, title: '다음 글', content, publishedAt: '2026-10-15T00:00:00',
	} } }));
	await page.emulateMedia({ reducedMotion: 'reduce' });
	const route = await openWithHeldBody('#section-2');
	await page.evaluate(async () => {
		const { default: router } = await import('/src/app/router/index.js');
		await router.push('/posts/2#section-3');
	});
	await page.getByRole('heading', { name: '다음 글', exact: true }).waitFor();
	await arrived(3);
	const calls = await page.evaluate(() => window.scrollCalls.length);
	await route.fallback();
	await page.clock.runFor(2500);
	assert.equal(new URL(page.url()).pathname, '/posts/2');
	assert.equal(new URL(page.url()).hash, '#section-3');
	await arrived(3);
	assert.equal(await page.evaluate(() => window.scrollCalls.length), calls);
});

for (const status of [200, 503]) {
	test(`a cold missing section finishes after the post responds HTTP ${status}`, async () => {
		const route = await openWithHeldBody('#section-99');
		await resetSamples();
		if (status === 200) {
			await route.fallback();
			await page.locator('#section-1').waitFor({ state: 'attached' });
		} else {
			await route.fulfill({ status, json: { success: false, message: '일시적으로 불러올 수 없습니다.' } });
			await page.getByRole('button', { name: '다시 시도', exact: true }).waitFor();
		}
		await page.waitForFunction(() => window.scrollCalls.some(call => call?.top === 0));
		assert.equal(await page.locator('#section-99').count(), 0);
	});
}

test('a generic hash can reach its rendered element while the cold post is still loading', async () => {
	// 짧은 스켈레톤 문서 끝에도 제목 아래로 뷰포트가 들어갈 여유를 둔다.
	await page.setViewportSize({ width: 1280, height: 360 });
	await page.emulateMedia({ reducedMotion: 'reduce' });
	const route = await openWithHeldBody('#comments-title');
	try {
		await page.waitForFunction(() => Math.abs(document.getElementById('comments-title').getBoundingClientRect().top - 88) < 2);
	} finally {
		await route.fallback();
	}
});

test('back restores the saved reading position even when the URL names an earlier section', async () => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await open('#section-2');
	await arrived(2);
	await page.mouse.wheel(0, 320);
	await page.waitForFunction(() => document.getElementById('section-2').getBoundingClientRect().bottom < 0);
	const saved = await page.evaluate(() => scrollY);
	await page.evaluate(async () => {
		const { default: router } = await import('/src/app/router/index.js');
		await router.push('/privacy');
	});
	await page.getByRole('heading', { level: 1 }).waitFor();
	await page.goBack();
	await page.locator('#section-2').waitFor({ state: 'attached' });
	await page.waitForFunction(y => Math.abs(scrollY - y) < 2, saved);
	assert.equal(new URL(page.url()).hash, '#section-2');
});
