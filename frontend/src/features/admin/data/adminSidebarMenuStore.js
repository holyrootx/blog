import { ref, watch } from 'vue';

import { getAdminSidebarMenus } from '../api/adminApi';
import { useAdminAuth } from './adminAuthStore';
import { getVisibleAdminMenus } from './adminMenus';

// 사이드바와 화면 제목 줄은 현재 관리자 세션의 조회 결과를 공유한다.
const { admin } = useAdminAuth();
const menus = ref([]);
const hasError = ref(false);
const isLoading = ref(false);
let menuSession = null;
let requestVersion = 0;

export function useAdminSidebarMenus() {
	watch(admin, syncMenuSession, { immediate: true, flush: 'sync' });

	return { menus, hasError, isLoading, retry };
}

function syncMenuSession(session) {
	if (session === menuSession) {
		return;
	}
	menuSession = session;
	menus.value = [];
	hasError.value = false;
	isLoading.value = false;
	if (session) {
		reloadAdminSidebarMenus();
	}
}

function retry() {
	if (hasError.value && !isLoading.value) {
		return reloadAdminSidebarMenus();
	}
}

// 저장 직후에는 진행 중인 조회가 있어도 변경된 목록을 새로 읽어야 한다.
export async function reloadAdminSidebarMenus() {
	const session = admin.value;
	if (!session) {
		return;
	}
	const version = ++requestVersion;
	isLoading.value = true;
	let nextMenus = [];
	let failed = false;
	try {
		nextMenus = getVisibleAdminMenus(await getAdminSidebarMenus());
	} catch (error) {
		failed = true;
		console.warn(error);
	}
	if (session === admin.value && version === requestVersion) {
		menus.value = nextMenus;
		hasError.value = failed;
		isLoading.value = false;
	}
}

/** 현재 경로가 속한 그룹의 이름. 못 찾으면 빈 문자열 */
export function findMenuGroupName(routePath) {
	const group = menus.value.find((menu) => menu.menuType === 'GROUP'
		&& (menu.items ?? []).some((item) => item.routePath === routePath));

	return group?.menuName ?? '';
}
