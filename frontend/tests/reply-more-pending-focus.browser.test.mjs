import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 댓글의 '답글 더 보기'는 받는 동안 native disabled 가 되어 누른 단추의 초점이 문서(BODY)로 떨어졌다.
// 실패(503)해 '답글 다시 시도'로 바뀌어도 BODY 라, 키보드로는 단추를 다시 찾아야 했다.
// 받는 동안과 실패 뒤, 다음 쪽이 남은 성공 뒤에도 단추에 초점이 남고, 그사이 다시 눌러도 요청은 시도마다 한 번이어야 한다.
// 마지막 쪽을 받아 단추가 사라지는 경우는 따로 정할 일이라 바꾸지 않고 그때 초점 값만 남긴다.
let server, browser, page, errors, writes, replyGets, answers, arrivals;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const unavailable = route => route.fulfill({ status: 503, json: { success: false, message: '답글 시험 오류' } });
const comment = (id, fields = {}) => ({ id, nickname: `회원${id}`, createdAt: '2026-10-15T09:00:00', content: `댓글 본문 ${id}`,
	mine: false, likeCount: 0, dislikeCount: 0, likedByMe: false, dislikedByMe: false, deleted: false, replies: [],
	...fields });
const thread = comment(1, { replies: [comment(101), comment(102)], replyHasNext: true, replyNextCursor: 102 });
const PAGES = {
	more: { items: [comment(103), comment(104)], hasNext: true, nextCursor: 104 },
	again: { items: [comment(105), comment(106)], hasNext: true, nextCursor: 106 },
	last: { items: [comment(107)], hasNext: false, nextCursor: null },
};
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const slot = (list, index) => (list[index] ??= deferred());
// 요청이 끝내 오지 않아도 시험이 멈추지 않고 이유를 남긴다
const arrived = index => Promise.race([slot(arrivals, index).promise, new Promise((resolve, reject) => {
	setTimeout(() => reject(new Error(`답글 요청 ${index + 1}번째가 오지 않았다`)), 8000).unref();
})]);
const answer = (index, outcome) => slot(answers, index).resolve(outcome);
const more = () => page.locator('#comment-1 .comment__more');
const nextFrames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
const focused = () => page.evaluate(() => {
	const active = document.activeElement;
	return !active || active === document.body ? 'BODY' : `${active.tagName}:${active.textContent.trim()}`;
});
const state = () => more().evaluate(button => ({
	ariaDisabled: button.getAttribute('aria-disabled'),
	disabled: button.disabled,
}));
// 받는 동안 키보드 초점 링과 그 뒤 배경의 대비(값만 남긴다)
const ringContrast = () => more().evaluate(button => {
	const canvas = document.createElement('canvas');
	canvas.width = 1;
	canvas.height = 1;
	const context = canvas.getContext('2d', { willReadFrequently: true });
	const rgba = value => {
		context.clearRect(0, 0, 1, 1);
		context.fillStyle = value;
		context.fillRect(0, 0, 1, 1);
		const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
		return { r, g, b, a: a / 255 };
	};
	const luminance = ({ r, g, b }) => {
		const [red, green, blue] = [r, g, b].map(value => {
			const channel = value / 255;
			return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
	};
	let background = { r: 255, g: 255, b: 255 };
	for (let node = button.parentElement; node; node = node.parentElement) {
		const layer = rgba(getComputedStyle(node).backgroundColor);
		if (layer.a >= 1) {
			background = layer;
			break;
		}
	}
	const style = getComputedStyle(button);
	const [light, dark] = [luminance(rgba(style.outlineColor)), luminance(background)].sort((a, b) => b - a);
	return {
		focusVisible: button.matches(':focus-visible'),
		outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`,
		opacity: style.opacity,
		contrast: Math.round(((light + 0.05) / (dark + 0.05)) * 100) / 100,
	};
});
// 기준의 받는 중 단추는 .comment__more 가 색·굵기·커서·배경·테두리를 모두 정해 UA 의 disabled 모양을 덮는다
const look = () => more().evaluate(button => {
	const probe = document.createElement('i');
	probe.style.color = 'var(--accent-dark)';
	document.body.append(probe);
	const accentDark = getComputedStyle(probe).color;
	probe.remove();
	const style = getComputedStyle(button);
	return {
		color: style.color === accentDark ? 'accent-dark' : style.color,
		fontWeight: style.fontWeight,
		cursor: style.cursor,
		opacity: style.opacity,
		background: style.backgroundColor,
		border: style.borderTopStyle,
		textDecoration: style.textDecorationLine,
	};
});

before(async () => {
	server = await createServer({ root: process.env.TEST_APP_ROOT || fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { host: '127.0.0.1', port: 0 } });
	await server.listen();
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });
beforeEach(async () => {
	errors = []; writes = []; replyGets = 0; answers = []; arrivals = [];
	page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	page.setDefaultTimeout(8000);
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/api/v1/**', async route => {
		const request = route.request();
		const path = new URL(request.url()).pathname;
		if (request.method() !== 'GET') {
			// 글 화면이 스스로 보내는 활동 시간·읽은 위치는 이 시험이 보는 쓰기가 아니다
			if (!/^\/api\/v1\/(blog\/posts\/\d+\/active-time|auth\/me\/reading-positions\/\d+)$/.test(path)) {
				writes.push(`${request.method()} ${path}`);
			}
			return ok(route);
		}
		if (path === '/api/v1/auth/me') {
			return route.fulfill({ status: 401, json: { success: false } });
		}
		if (path === '/api/v1/blog/posts/1/comments/1/replies') {
			const index = replyGets;
			replyGets += 1;
			slot(arrivals, index).resolve();
			const outcome = await slot(answers, index).promise;
			return outcome === 'fail' ? unavailable(route) : ok(route, PAGES[outcome]);
		}
		if (path === '/api/v1/blog/posts/1/comments') {
			return ok(route, { total: 1, items: [thread], hasNext: false });
		}
		if (path === '/api/v1/blog/posts/1') {
			return ok(route, { id: 1, categoryId: 1, categoryName: '개발', title: '테스트 글 1', excerpt: '본문 확인',
				content: '본문입니다.', publishedAt: '2026-10-15T09:00:00', views: 1 });
		}
		if (path.endsWith('/related')) {
			return ok(route, []);
		}
		return ok(route);
	});
	await page.goto(`${server.resolvedUrls.local[0]}posts/1`);
	await more().waitFor();
});
afterEach(async () => {
	await page?.close();
	assert.deepEqual({ errors, writes }, { errors: [], writes: [] });
});

test("'답글 더 보기'는 받는 동안과 503 뒤, 다음 쪽이 남은 성공 뒤에도 초점을 지키고 시도마다 한 번만 받는다", async t => {
	await more().focus();
	await page.keyboard.press('Enter');
	await arrived(0);
	await nextFrames();
	const pending = { focus: await focused(), ...await state() };
	t.diagnostic(`받는 동안 초점 링: ${JSON.stringify(await ringContrast())}`);
	// 받는 동안 같은 자리에서 Enter 를 다시 눌러도 요청은 늘지 않는다. 마우스 클릭은 초점을 옮겨
	// 실패 뒤 판정을 흐리므로(기준에서는 댓글 항목으로 간다) 아래 세 번째 시도에서 따로 넣는다
	await page.keyboard.press('Enter');
	await nextFrames();
	const getsWhilePending = replyGets;
	answer(0, 'fail');
	await page.getByRole('alert').getByText('답글을 불러오지 못했습니다. 다시 시도해 주세요.', { exact: true }).waitFor();
	await nextFrames();
	const failed = { focus: await focused(), ...await state() };

	const kept = label => `BUTTON:${label}`;
	assert.deepEqual({ pending: pending.focus, failed: failed.focus },
		{ pending: kept('답글 불러오는 중…'), failed: kept('답글 다시 시도') });
	assert.deepEqual({ pending, getsWhilePending, failed }, {
		pending: { focus: kept('답글 불러오는 중…'), ariaDisabled: 'true', disabled: false },
		getsWhilePending: 1,
		failed: { focus: kept('답글 다시 시도'), ariaDisabled: 'false', disabled: false },
	});

	// 남은 초점에서 Enter 로 다시 시도한다. 다음 쪽이 남았으면 같은 단추에 초점이 남는다
	await page.keyboard.press('Enter');
	await arrived(1);
	answer(1, 'more');
	await page.locator('#comment-104').waitFor();
	await nextFrames();
	assert.equal(await focused(), kept('답글 더 보기'));

	// 받는 동안 Enter 와 강제 클릭을 다시 넣어도 그 시도의 요청은 하나다
	await page.keyboard.press('Enter');
	await arrived(2);
	await nextFrames();
	await page.keyboard.press('Enter');
	await more().click({ force: true });
	await nextFrames();
	const getsWhileRetrying = replyGets;
	answer(2, 'again');
	await page.locator('#comment-106').waitFor();
	await nextFrames();
	assert.equal(getsWhileRetrying, 3);

	// 마지막 쪽을 받으면 단추가 사라진다. 이번 범위 밖이라 초점 값만 남긴다
	await page.keyboard.press('Enter');
	await arrived(3);
	answer(3, 'last');
	await page.locator('#comment-107').waitFor();
	await nextFrames();
	t.diagnostic(`마지막 쪽 성공 뒤 초점(단추가 사라짐, 이번 범위 밖): ${await focused()}`);
	assert.deepEqual({ button: await more().count(), gets: replyGets }, { button: 0, gets: 4 });
});

test("'답글 더 보기'의 받는 동안 모습은 기준과 같다(마우스를 올린 모습 포함)", async () => {
	const resting = await look();
	await more().click();
	await arrived(0);
	await page.mouse.move(0, 0);
	await nextFrames();
	const pendingResting = await look();
	const box = await more().boundingBox();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	const pendingHovered = await look();
	await page.mouse.move(0, 0);
	answer(0, 'fail');
	await page.getByRole('alert').getByText('답글을 불러오지 못했습니다. 다시 시도해 주세요.', { exact: true }).waitFor();
	await nextFrames();
	const failed = await look();
	const usual = {
		color: 'accent-dark', fontWeight: '700', cursor: 'pointer', opacity: '1', background: 'rgba(0, 0, 0, 0)',
		border: 'none', textDecoration: 'none',
	};
	assert.deepEqual({ resting, pendingResting, pendingHovered, failed },
		{ resting: usual, pendingResting: usual, pendingHovered: usual, failed: usual });
});
