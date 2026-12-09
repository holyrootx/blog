import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const membersPath = '/api/v1/admin/blog/members';
const suspendPath = `${membersPath}/17/suspend`;
const releasePath = `${membersPath}/18/unsuspend`;
const suspendTitle = '이 회원을 정지할까요?';
const releaseTitle = '회원 정지를 해제할까요?';
const failedMessage = '정지 요청에 실패했습니다.';
const ok = (route, data = null) => route.fulfill({ json: { success: true, data } });
const rejectSuspension = route => route.fulfill({ status: 503, json: { success: false, message: failedMessage } });

let server, browser, page, members, writes, listReads, captureSuspension;

before(async () => {
	server = await createServer({
		root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
		plugins: [vue()], server: { host: '127.0.0.1', port: 0 },
	});
	await server.listen();
	browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
});
after(async () => {
	await browser?.close();
	await server?.close();
});
afterEach(async () => { await page?.close(); });

beforeEach(async () => {
	members = [
		{ id: 17, nickname: '첫 회원', status: 'ACTIVE' },
		{ id: 18, nickname: '다음 회원', status: 'SUSPENDED' },
	];
	writes = [];
	listReads = 0;
	captureSuspension = null;
	page = await browser.newPage();
	page.setDefaultTimeout(6000);
	await page.route('**/api/v1/**', route => {
		const path = new URL(route.request().url()).pathname;
		if (route.request().method() === 'POST') {
			writes.push(path);
			if (path === suspendPath && captureSuspension) {
				captureSuspension(route);
				return;
			}
			if (path === suspendPath) {
				members[0].status = 'SUSPENDED';
			} else if (path === releasePath) {
				members[1].status = 'ACTIVE';
			} else {
				return route.abort();
			}
			return ok(route);
		}
		if (path === membersPath) {
			listReads++;
			return ok(route, { items: members, page: 0, size: 20, totalPages: 1, totalElements: 2,
				statusCounts: { all: 2, active: members.filter(m => m.status === 'ACTIVE').length,
					suspended: members.filter(m => m.status === 'SUSPENDED').length, withdrawn: 0 } });
		}
		if (path === '/api/v1/admin/auth/me') {
			return ok(route, { username: 'admin', role: 'ROLE_ADMIN' });
		}
		if (path === '/api/v1/auth/me') {
			return ok(route, { id: 1, nickname: '관리자', role: 'ROLE_ADMIN' });
		}
		if (path.endsWith('/csrf')) {
			return ok(route, { headerName: 'X-CSRF-TOKEN', token: 'fixture' });
		}
		if (path.endsWith('/notifications/unread-count')) {
			return ok(route, 0);
		}
		return ok(route, []);
	});
	await page.goto(new URL('/admin/members', server.resolvedUrls.local[0]).href);
});

const row = nickname => page.getByRole('row').filter({ hasText: nickname });
const dialog = name => page.getByRole('dialog', { name, exact: true });
const button = (parent, name) => parent.getByRole('button', { name, exact: true });

async function startSuspension() {
	await button(row('첫 회원'), '정지').click();
	const { promise, resolve, reject } = Promise.withResolvers();
	captureSuspension = resolve;
	const timer = setTimeout(() => reject(new Error('회원 17의 정지 요청이 도착하지 않았습니다.')), 6000);
	try {
		const [route] = await Promise.all([promise, button(dialog(suspendTitle), '정지').click()]);
		return route;
	} finally {
		clearTimeout(timer);
		captureSuspension = null;
	}
}

for (const status of [200, 503]) {
	test(`이전 회원의 정지 응답 ${status} 뒤에도 다음 회원의 확인창을 유지한다`, async () => {
		const held = await startSuspension();
		await button(dialog(suspendTitle), '취소').click();
		await button(row('다음 회원'), '해제').click();
		const next = dialog(releaseTitle);
		await next.getByText('다음 회원', { exact: true }).waitFor();
		assert.equal(await button(next, '처리 중…').isDisabled(), true);
		assert.deepEqual(writes, [suspendPath]);

		if (status === 200) {
			members[0].status = 'SUSPENDED';
			await ok(held);
			await button(row('첫 회원'), '해제').waitFor();
		} else {
			await rejectSuspension(held);
		}
		await button(next, '정지 해제').waitFor();
		assert.equal(await next.getByText('다음 회원', { exact: true }).isVisible(), true);
		assert.equal(await next.getByText(failedMessage, { exact: true }).count(), 0);
		assert.deepEqual(writes, [suspendPath]);
		assert.equal(listReads, status === 200 ? 2 : 1);

		await button(next, '정지 해제').click();
		await next.waitFor({ state: 'hidden' });
		await button(row('다음 회원'), '정지').waitFor();
		assert.deepEqual(writes, [suspendPath, releasePath]);
		assert.equal(listReads, status === 200 ? 3 : 2);
	});
}

test('같은 확인창의 실패는 대상과 오류를 유지하고 다시 정지할 수 있다', async () => {
	const held = await startSuspension();
	const own = dialog(suspendTitle);
	await rejectSuspension(held);
	await own.getByText(failedMessage, { exact: true }).waitFor();
	assert.equal(await own.getByText('첫 회원', { exact: true }).isVisible(), true);
	assert.equal(listReads, 1);
	await button(own, '정지').click();
	await own.waitFor({ state: 'hidden' });
	await button(row('첫 회원'), '해제').waitFor();
	assert.deepEqual(writes, [suspendPath, suspendPath]);
	assert.equal(listReads, 2);
});
