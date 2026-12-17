import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';

// 댓글 동작 단추(.comment__action)는 키보드 초점이 와도 글자색만 --accent-dark 로 바꾸고 outline 을 없앴다.
// '지우기'(--danger)는 처음부터 그 색이라 초점이 와도 아무것도 바뀌지 않았고, '취소'·'수정'도 색 차이만 약하게 났다.
// 키보드 초점(:focus-visible)에는 배경과 3:1 이상 대비인 테두리가 잘리지 않고 보여야 하고,
// 마우스로 누를 때와 hover·active 모양은 그대로여야 한다.
// 테두리 색은 --accent-strong 이다. --accent 는 방명록 대상 글 강조(--accent-soft) 위에서 라이트 2.99:1 로 3:1 에 못 미쳤다.
// '댓글 더 보기'(.comments__more)도 초점이 테두리 색 변화(2.47:1)뿐이라 같은 테두리를 더한다.
let server, browser, page, errors, writes, session, commentsHasNext;
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const member = { id: 7, nickname: '테스터', role: 'ROLE_USER' };
const admin = { id: 1, nickname: '운영자', role: 'ROLE_ADMIN' };
const comment = (id, fields = {}) => ({ id, nickname: `회원${id}`, createdAt: '2026-10-15T09:00:00', content: `댓글 본문 ${id}`,
	mine: false, likeCount: 0, dislikeCount: 0, likedByMe: false, dislikedByMe: false, replies: [], ...fields });
const entry = (id, fields = {}) => ({ id, nickname: `손님${id}`, writtenByAdmin: false, content: `방명록 인사 ${id}`,
	secret: false, readable: true, mine: false, edited: false, hiddenByAdmin: false, reportedByMe: false,
	createdAt: '2026-10-17T21:30:00', reply: null, ...fields });
const reply = content => ({ nickname: '운영자', content, repliedAt: '2026-10-17T22:00:00' });
const THEMES = ['light', 'dark'];

// 테두리는 단추 바깥에 그려지므로, 단추 뒤에 처음 칠해진 배경(반투명이면 겹쳐서)과 대비를 잰다.
// 계산값 색을 canvas 로 sRGB 로 바꿔 color()·oklch() 같은 표기도 같은 방식으로 다룬다
const ring = locator => locator.evaluate(el => {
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
	const luminance = color => {
		const [r, g, b] = [color.r, color.g, color.b].map(value => {
			const channel = value / 255;
			return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	};
	const layers = [];
	for (let node = el.parentElement; node; node = node.parentElement) {
		const layer = rgba(getComputedStyle(node).backgroundColor);
		if (layer.a > 0) {
			layers.push(layer);
			if (layer.a >= 1) {
				break;
			}
		}
	}
	let background = { r: 255, g: 255, b: 255 };
	for (const layer of layers.reverse()) {
		background = {
			r: layer.r * layer.a + background.r * (1 - layer.a),
			g: layer.g * layer.a + background.g * (1 - layer.a),
			b: layer.b * layer.a + background.b * (1 - layer.a),
		};
	}
	const style = getComputedStyle(el);
	const outline = rgba(style.outlineColor);
	const [light, dark] = [luminance(outline), luminance(background)].sort((a, b) => b - a);
	const reach = (parseFloat(style.outlineOffset) || 0) + (parseFloat(style.outlineWidth) || 0);
	const box = el.getBoundingClientRect();
	let clippedBy = null;
	for (let node = el.parentElement; node && node !== document.documentElement; node = node.parentElement) {
		const parent = getComputedStyle(node);
		if (parent.overflowX === 'visible' && parent.overflowY === 'visible') {
			continue;
		}
		const area = node.getBoundingClientRect();
		const inside = box.left - reach >= area.left && box.top - reach >= area.top
			&& box.right + reach <= area.right && box.bottom + reach <= area.bottom;
		if (!inside) {
			clippedBy = node.className || node.tagName;
			break;
		}
	}
	const hex = color => `#${[color.r, color.g, color.b]
		.map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`;
	return {
		focused: document.activeElement === el,
		focusVisible: el.matches(':focus-visible'),
		outline: `${style.outlineStyle} ${style.outlineWidth} ${hex(outline)} offset ${style.outlineOffset}`,
		visible: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2 && outline.a > 0,
		background: hex(background),
		contrast: Math.round(((light + 0.05) / (dark + 0.05)) * 100) / 100,
		clippedBy,
	};
});

// 마우스로 다룰 때 모양. 초점 표시가 없는지와 글자색·굵기만 본다
const look = locator => locator.evaluate(el => {
	const style = getComputedStyle(el);
	return {
		focused: document.activeElement === el,
		focusVisible: el.matches(':focus-visible'),
		outlineStyle: style.outlineStyle,
		color: style.color,
		fontWeight: style.fontWeight,
	};
});
const cssColor = name => page.evaluate(token => {
	const probe = document.createElement('i');
	probe.style.color = `var(${token})`;
	document.body.append(probe);
	const color = getComputedStyle(probe).color;
	probe.remove();
	return color;
}, name);

// 토큰 색을 #rrggbb 로. 테두리 색이 정해진 토큰인지 맞춰 볼 때 쓴다
const tokenHex = async name => `#${(await cssColor(name)).match(/\d+/g).slice(0, 3)
	.map(value => Number(value).toString(16).padStart(2, '0')).join('')}`;

function assertRings(t, label, rings, ringHex) {
	t.diagnostic(`${label} ${JSON.stringify(rings)}`);
	for (const [name, measured] of Object.entries(rings)) {
		const state = { focused: measured.focused, focusVisible: measured.focusVisible };
		assert.deepEqual(state, { focused: true, focusVisible: true }, `${label} '${name}'에 키보드 초점이 있어야 한다`);
		assert.equal(measured.visible, true, `${label} '${name}' 초점 테두리: ${measured.outline}`);
		assert.ok(measured.contrast >= 3, `${label} '${name}' 테두리 대비 ${measured.contrast}:1 (배경 ${measured.background})`);
		assert.equal(measured.clippedBy, null, `${label} '${name}' 테두리가 ${measured.clippedBy}에 잘린다`);
		assert.ok(measured.outline.includes(ringHex), `${label} '${name}' 테두리 색은 --accent-strong(${ringHex})이어야 한다: ${measured.outline}`);
	}
}

async function visit(path, theme) {
	await page.emulateMedia({ colorScheme: theme });
	await page.goto(`${server.resolvedUrls.local[0]}${path}`);
	assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), theme === 'dark');
}

async function openMyComment(theme) {
	session = member;
	await visit('posts/1', theme);
	const item = page.locator('#comment-42');
	await item.getByText('내가 쓴 댓글', { exact: true }).waitFor();
	return item;
}

before(async () => {
	server = await createServer({ root: process.env.TEST_APP_ROOT || fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { host: '127.0.0.1', port: 0 } });
	await server.listen();
	browser = await chromium.launch({ headless: true,
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });
beforeEach(async () => {
	errors = []; writes = []; session = member; commentsHasNext = false;
	page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	page.setDefaultTimeout(8000);
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/api/v1/**', async route => {
		const request = route.request();
		const url = new URL(request.url());
		const path = url.pathname;
		if (request.method() !== 'GET') {
			// 글 화면이 마우스 활동 뒤 스스로 보내는 활동 시간·읽은 위치는 이 시험이 보는 쓰기가 아니다
			if (!/^\/api\/v1\/(blog\/posts\/\d+\/active-time|auth\/me\/reading-positions\/\d+)$/.test(path)) {
				writes.push(`${request.method()} ${path}`);
			}
			return ok(route);
		}
		if (path === '/api/v1/auth/me') {
			return ok(route, session);
		}
		if (path === '/api/v1/admin/auth/me' && session === admin) {
			return ok(route, { username: 'admin', role: 'ROLE_ADMIN' });
		}
		if (path.endsWith('/csrf')) {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'test' });
		}
		if (path.endsWith('/notifications/unread-count')) {
			return ok(route, 0);
		}
		if (path === '/api/v1/blog/posts/1/comments') {
			// '댓글 더 보기' 경우: 다음 쪽은 503 으로 답해 자동으로 더 받지 않고 단추가 그 자리에 남게 한다
			if (url.searchParams.has('cursor')) {
				return route.fulfill({ status: 503, json: { success: false, code: 'TEST_UNAVAILABLE', message: '다음 댓글 시험 오류' } });
			}
			return ok(route, { total: commentsHasNext ? 3 : 2, hasNext: commentsHasNext, nextCursor: commentsHasNext ? 'c2' : null, items: [
				comment(41, { likeCount: 1, likedByMe: true }),
				comment(42, { nickname: member.nickname, content: '내가 쓴 댓글', mine: true }),
			] });
		}
		if (path === '/api/v1/blog/posts/1') {
			return ok(route, { id: 1, categoryId: 1, categoryName: '개발', title: '테스트 글 1', excerpt: '본문 확인',
				content: '본문입니다.', publishedAt: '2026-10-15T09:00:00', views: 1 });
		}
		if (path.endsWith('/related')) {
			return ok(route, []);
		}
		if (path === '/api/v1/blog/guestbook') {
			const items = [entry(11, { reply: reply('와 주셔서 고마워요') }), entry(22)];
			return ok(route, { items, page: 0, size: 10, totalElements: items.length, totalPages: 1, maxLength: 500 });
		}
		return ok(route);
	});
});
afterEach(async () => {
	await page?.close();
	assert.deepEqual({ errors, writes }, { errors: [], writes: [] });
});

for (const theme of THEMES) {
	test(`${theme}: 공개 댓글의 '수정'과 확인 줄 '지우기'·'취소'에 키보드로 가면 초점 테두리가 보인다`, async t => {
		const item = await openMyComment(theme);
		await item.getByRole('button', { name: '삭제', exact: true }).click();
		await item.getByText('정말 지울까요?', { exact: true }).waitFor();
		const edit = item.getByRole('button', { name: '수정', exact: true });
		const confirm = item.getByRole('button', { name: '지우기', exact: true });
		const cancel = item.getByRole('button', { name: '취소', exact: true });

		// 프로그램 초점이 아니라 Tab·Shift+Tab 으로 옮겨 키보드 초점(:focus-visible)을 만든다
		await edit.focus();
		await page.keyboard.press('Tab');
		const rings = { 지우기: await ring(confirm) };
		await page.keyboard.press('Tab');
		rings['취소'] = await ring(cancel);
		await page.keyboard.press('Shift+Tab');
		await page.keyboard.press('Shift+Tab');
		rings['수정'] = await ring(edit);
		assertRings(t, `${theme} 공개 댓글`, rings, await tokenHex('--accent-strong'));
	});

	test(`${theme}: 방명록 운영자 답글의 '수정'·'삭제'와 확인 줄 '지우기'·'취소'에도 같은 초점 테두리가 보인다`, async t => {
		session = admin;
		await visit('guestbook', theme);
		const row = page.locator('#guestbook-11 .guestbook-reply');
		await row.getByText('와 주셔서 고마워요', { exact: true }).waitFor();
		const edit = row.getByRole('button', { name: '수정', exact: true });
		const remove = row.getByRole('button', { name: '삭제', exact: true });

		await edit.focus();
		await page.keyboard.press('Tab');
		const rings = { 삭제: await ring(remove) };
		await page.keyboard.press('Shift+Tab');
		rings['수정'] = await ring(edit);

		await remove.click();
		await row.getByText('답글을 지울까요?', { exact: true }).waitFor();
		const confirm = row.getByRole('button', { name: '지우기', exact: true });
		const cancel = row.getByRole('button', { name: '취소', exact: true });
		await cancel.focus();
		await page.keyboard.press('Shift+Tab');
		rings['지우기'] = await ring(confirm);
		await page.keyboard.press('Tab');
		rings['취소'] = await ring(cancel);
		assertRings(t, `${theme} 방명록 답글`, rings, await tokenHex('--accent-strong'));
	});

	test(`${theme}: 방명록 대상 글(?entry=) 강조 배경 위의 '신고'와 운영자 답글 단추에도 3:1 이상 테두리가 보인다`, async t => {
		session = admin;
		await visit('guestbook?entry=11', theme);
		const target = page.locator('#guestbook-11.guestbook-entry--target');
		await target.getByText('와 주셔서 고마워요', { exact: true }).waitFor();
		const report = target.getByRole('button', { name: /신고/ }).first();
		const reply = target.locator('.guestbook-reply');
		const buttons = {
			신고: report,
			'답글 수정': reply.getByRole('button', { name: '수정', exact: true }),
			'답글 삭제': reply.getByRole('button', { name: '삭제', exact: true }),
		};
		// 프로그램 초점 뒤 Shift+Tab·Tab 으로 다시 와서 키보드 초점을 만든다
		const rings = {};
		for (const [name, locator] of Object.entries(buttons)) {
			await locator.focus();
			await page.keyboard.press('Shift+Tab');
			await page.keyboard.press('Tab');
			rings[name] = await ring(locator);
		}
		assert.equal(rings['신고'].background, await tokenHex('--accent-soft'), '대상 글 강조 배경 위에서 재야 한다');
		assertRings(t, `${theme} 방명록 대상 글`, rings, await tokenHex('--accent-strong'));
	});

	test(`${theme}: '댓글 더 보기'에 키보드로 가면 3:1 이상 테두리가 보이고, hover·마우스 누름 모양은 그대로다`, async t => {
		commentsHasNext = true;
		await openMyComment(theme);
		const more = page.locator('.comments__more');
		// 자동으로 다음 쪽을 받으려다 503 이 되면 단추가 '댓글 다시 시도'로 남는다. 그 뒤에는 자동으로 받지 않는다
		await page.locator('.comments__sentinel').scrollIntoViewIfNeeded();
		await more.getByText('댓글 다시 시도', { exact: true }).waitFor();
		await more.focus();
		await page.keyboard.press('Shift+Tab');
		await page.keyboard.press('Tab');
		assertRings(t, `${theme} 댓글 더 보기`, { '댓글 더 보기': await ring(more) }, await tokenHex('--accent-strong'));

		const appearance = locator => locator.evaluate(el => {
			const style = getComputedStyle(el);
			return { focusVisible: el.matches(':focus-visible'), outlineStyle: style.outlineStyle, border: style.borderTopColor,
				color: style.color };
		});
		await page.mouse.move(0, 0);
		await page.evaluate(() => document.activeElement?.blur());
		const resting = await appearance(more);
		const box = await more.boundingBox();
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
		const hovered = await appearance(more);
		// 단추 위에서 누른 채 밖에서 떼면 click 없이 마우스 초점만 남는다
		await page.mouse.down();
		const pressed = await appearance(more);
		await page.mouse.move(0, 0);
		await page.mouse.up();
		const [line, accent, muted, accentDark] = await Promise.all(['--line', '--accent', '--text-muted', '--accent-dark'].map(cssColor));
		assert.deepEqual({ resting, hovered, pressed }, {
			resting: { focusVisible: false, outlineStyle: 'none', border: line, color: muted },
			hovered: { focusVisible: false, outlineStyle: 'none', border: accent, color: accentDark },
			pressed: { focusVisible: false, outlineStyle: 'none', border: accent, color: accentDark },
		});
	});
}

test('공개 댓글 고치기 폼의 \'취소\'·\'저장\'에도 키보드로 가면 같은 초점 테두리가 보인다', async t => {
	const item = await openMyComment('light');
	await item.getByRole('button', { name: '수정', exact: true }).click();
	const input = item.locator('.comment-edit__input');
	await input.waitFor();
	const cancel = item.locator('.comment-edit__actions').getByRole('button', { name: '취소', exact: true });
	const save = item.locator('.comment-edit__actions').getByRole('button', { name: '저장', exact: true });

	await input.focus();
	await page.keyboard.press('Tab');
	const rings = { 취소: await ring(cancel) };
	await page.keyboard.press('Tab');
	rings['저장'] = await ring(save);
	assertRings(t, 'light 고치기 폼', rings, await tokenHex('--accent-strong'));
});

test('마우스로 누를 때(초점은 가도 :focus-visible 아님)와 hover·active 모양은 그대로다', async () => {
	const item = await openMyComment('light');
	await item.getByRole('button', { name: '삭제', exact: true }).click();
	await item.getByText('정말 지울까요?', { exact: true }).waitFor();
	const accentDark = await cssColor('--accent-dark');
	const muted = await cssColor('--text-muted');
	const buttons = {
		수정: item.getByRole('button', { name: '수정', exact: true }),
		지우기: item.getByRole('button', { name: '지우기', exact: true }),
		취소: item.getByRole('button', { name: '취소', exact: true }),
	};

	const observed = {};
	for (const [name, locator] of Object.entries(buttons)) {
		await page.mouse.move(0, 0);
		const resting = await look(locator);
		const box = await locator.boundingBox();
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
		const hovered = await look(locator);
		// 단추 위에서 누른 채 밖에서 떼면 click 없이 마우스 초점만 남는다
		await page.mouse.down();
		const pressed = await look(locator);
		await page.mouse.move(0, 0);
		await page.mouse.up();
		observed[name] = { resting, hovered, pressed };
	}
	const at = (color, fontWeight, extra = {}) => ({
		focused: false, focusVisible: false, outlineStyle: 'none', color, fontWeight, ...extra,
	});
	const pressedAt = (color, fontWeight) => at(color, fontWeight, { focused: true });
	assert.deepEqual(observed, {
		수정: { resting: at(muted, '400'), hovered: at(accentDark, '400'), pressed: pressedAt(accentDark, '400') },
		지우기: { resting: at(accentDark, '700'), hovered: at(accentDark, '700'), pressed: pressedAt(accentDark, '700') },
		취소: { resting: at(muted, '400'), hovered: at(accentDark, '400'), pressed: pressedAt(accentDark, '400') },
	});

	// 내가 누른 반응(--active)은 굵고 진한 색 그대로다
	await page.mouse.move(0, 0);
	const liked = page.locator('#comment-41').getByRole('button', { name: '좋아요', exact: true });
	assert.deepEqual(await look(liked), at(accentDark, '700'));
});
