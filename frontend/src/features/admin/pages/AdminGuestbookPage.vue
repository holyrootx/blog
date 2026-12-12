<script setup>
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { getAdminGuestbook } from '../api/adminApi';
import AdminDataGrid from '../components/AdminDataGrid.vue';
import AdminGridToolbar from '../components/AdminGridToolbar.vue';
import AdminGuestbookDetailModal from '../components/AdminGuestbookDetailModal.vue';
import AdminPageHeader from '../components/AdminPageHeader.vue';
import AdminPageSize from '../components/AdminPageSize.vue';
import AdminPagination from '../components/AdminPagination.vue';
import AdminSearchPanel from '../components/AdminSearchPanel.vue';
import AdminSegmented from '../components/AdminSegmented.vue';
import AdminTextInput from '../components/AdminTextInput.vue';
import { useAdminListRequest } from '../composables/useAdminListRequest';
import { topModalPanel } from '../../../shared/components/modalStack';
import { notifySuccess } from '../../../shared/toast/toastStore';

/**
 * 방명록 관리.
 *
 * <p>"답글 없음" 거르기와 숫자는 두지 않는다. 방명록은 답할 의무가 있는 자리가 아니라서,
 * 안 단 답글을 밀린 일처럼 세면 들어올 때마다 독촉을 보는 셈이 된다.</p>
 */
const FILTERS = ['ALL', 'REPORTED', 'HIDDEN', 'DELETED'];
const EMPTY_CONDITION = { status: 'ALL', keyword: '' };
const COLUMNS = [
	{ key: 'nickname', label: '쓴 사람', width: '140px' },
	{ key: 'content', label: '내용' },
	{ key: 'state', label: '상태', width: '120px', align: 'center' },
	{ key: 'reports', label: '신고', width: '120px', align: 'center' },
	{ key: 'createdAt', label: '쓴 시각', width: '150px' },
];

const route = useRoute();
const router = useRouter();
const condition = reactive({
	...EMPTY_CONDITION,
	status: FILTERS.includes(String(route.query.status)) ? String(route.query.status) : 'ALL',
});
const applied = ref({ ...condition });

const entries = ref([]);
const statusCounts = ref(null);
const totalElements = ref(null);
const totalPages = ref(0);
const page = ref(1);
const pageSize = ref(20);
const detailId = ref(null);
const pageElement = ref(null);
const searchButton = ref(null);
let detailOpening = null;

const { loading, loadError, load: requestEntries } = useAdminListRequest({
	request: getAdminGuestbook,
	apply(result) {
		entries.value = result.items;
		statusCounts.value = result.statusCounts;
		totalElements.value = result.totalElements;
		totalPages.value = result.totalPages;
	},
	errorMessage: '방명록 목록을 불러오지 못했습니다.',
	onError(error) {
		console.error(error);
		entries.value = [];
	},
});

const statusOptions = computed(() => [
	{ value: 'ALL', label: statusLabel('전체', statusCounts.value?.all) },
	{ value: 'REPORTED', label: statusLabel('신고', statusCounts.value?.reported) },
	{ value: 'HIDDEN', label: statusLabel('가림', statusCounts.value?.hidden) },
	{ value: 'DELETED', label: statusLabel('지움', statusCounts.value?.deleted) },
]);

onMounted(() => {
	loadEntries(applied.value);
});

// 상세는 목록 응답과 별개다. 쿼리를 받은 이동에서 즉시 소비해 다음 이동보다 먼저 정리한다.
watch(() => route.name === 'admin-guestbook' ? route.query.entry : null, (target) => {
	const id = typeof target === 'string' && /^\d+$/.test(target) ? Number(target) : null;
	if (!Number.isSafeInteger(id) || id <= 0) {
		return;
	}
	openDetail(id);
	const query = { ...route.query };
	delete query.entry;
	void router.replace({ query, hash: route.hash });
}, { immediate: true, flush: 'sync' });

function loadEntries(searchCondition) {
	statusCounts.value = null;
	totalElements.value = null;
	return requestEntries({
		...searchCondition,
		page: page.value - 1,
		size: pageSize.value,
	});
}

function search() {
	page.value = 1;
	applied.value = { ...condition };
	return loadEntries(applied.value);
}

function reload() {
	return loadEntries(applied.value);
}

function reset() {
	Object.assign(condition, EMPTY_CONDITION);
}

function changePage(nextPage) {
	page.value = nextPage;
	return reload();
}

function changePageSize(nextSize) {
	pageSize.value = nextSize;
	page.value = 1;
	return reload();
}

function openDetail(id, trigger = null) {
	detailOpening = { id, trigger };
	detailId.value = id;
}

async function closeDetail() {
	const opening = detailOpening;
	const path = route.fullPath;
	detailId.value = null;
	if (!opening?.trigger) {
		detailOpening = null;
		return;
	}

	await nextTick();
	// BaseModal의 원래 초점 복원을 먼저 기다린다.
	await nextTick();
	if (detailOpening !== opening) {
		return;
	}
	detailOpening = null;
	if (opening.trigger.isConnected || route.fullPath !== path || !pageElement.value?.isConnected
		|| document.activeElement !== document.body || topModalPanel()) {
		return;
	}

	const replacement = loading.value ? null : pageElement.value.querySelector(
		`[data-guestbook-detail-id="${CSS.escape(String(opening.id))}"]`,
	);
	(replacement ?? searchButton.value)?.focus({ preventScroll: true });
}

async function onChanged(message) {
	notifySuccess(message);
	await reload();
}

function stateLabel(row) {
	if (row.contentPurged) {
		return '파기됨';
	}
	// 쓴 사람이 지운 뒤 운영자가 가린 글도 "지움" 이다. 되살릴 수 없는 글이라 "가림" 과 갈라 둔다
	if (row.deletedByWriter) {
		return '지움';
	}
	if (row.hiddenByAdmin) {
		return '가림';
	}
	return '공개';
}

function formatCount(value) {
	return value.toLocaleString('ko-KR');
}

function statusLabel(label, count) {
	return count === undefined ? label : `${label} ${formatCount(count)}`;
}

function formatDateTime(value) {
	if (!value) {
		return '-';
	}
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) {
		return '-';
	}

	return new Intl.DateTimeFormat('ko-KR', {
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		hour12: false,
	}).format(date);
}
</script>

<template>
	<div ref="pageElement" class="admin-guestbook-page">
		<AdminPageHeader title="방명록 관리" group="콘텐츠">
			<template #meta>
				<template v-if="statusCounts">
					전체 {{ formatCount(statusCounts.all) }}개 · 신고 대기 {{ formatCount(statusCounts.reported) }}개
				</template>
				<template v-else>{{ loadError ? '건수 확인 불가' : '건수 확인 중' }}</template>
			</template>
		</AdminPageHeader>

		<AdminSearchPanel :collapsible="false" @search="search">
			<AdminTextInput
				v-model="condition.keyword"
				label="검색"
				placeholder="쓴 사람, 내용"
			/>
			<AdminSegmented
				v-model="condition.status"
				label="상태"
				:options="statusOptions"
			/>
		</AdminSearchPanel>

		<AdminGridToolbar :total-count="totalElements">
			<template #left>
				<AdminPageSize :model-value="pageSize" @update:model-value="changePageSize" />
			</template>
			<template #right>
				<button class="admin-button" type="button" @click="reset">초기화</button>
				<button ref="searchButton" class="admin-button admin-button--solid" type="button" @click="search">조회</button>
			</template>
		</AdminGridToolbar>

		<AdminDataGrid
			:columns="COLUMNS"
			:rows="entries"
			:loading="loading"
			:error-text="loadError"
			empty-text="조건에 맞는 방명록 글이 없습니다."
			row-clickable
			@row-click="openDetail($event.id)"
			@retry="reload"
		>
			<template #cell-nickname="{ row }">
				<span class="admin-guestbook__writer">
					<button
						class="admin-guestbook__detail-button"
						type="button"
						:data-guestbook-detail-id="row.id"
						:aria-label="`${row.nickname} 님의 방명록 글 상세 열기`"
						@click.stop="openDetail(row.id, $event.currentTarget)"
					>{{ row.nickname }}</button>
					<small>{{ row.writtenByAdmin ? '관리자' : '회원' }}</small>
				</span>
			</template>

			<template #cell-content="{ row }">
				<span class="admin-guestbook__content">
					<span class="admin-guestbook__flags">
						<span v-if="row.secret" class="admin-badge admin-badge--off">비밀글</span>
						<span v-if="row.edited" class="admin-badge admin-badge--off">수정됨</span>
						<span v-if="row.replyContent" class="admin-badge admin-badge--on">답글 있음</span>
					</span>
					<span v-if="row.contentPurged" class="admin-guestbook__purged">보관 기간이 지나 원문을 파기했습니다.</span>
					<span v-else class="admin-guestbook__text">{{ row.content }}</span>
				</span>
			</template>

			<template #cell-state="{ row }">
				<span class="admin-badge" :class="row.deleted ? 'admin-badge--off' : 'admin-badge--on'">
					{{ stateLabel(row) }}
				</span>
			</template>

			<!-- 처리한 것과 대기를 나눈다. 전체만 보이면 처리해도 숫자가 그대로라 무엇을 안 봤는지 모른다 -->
			<template #cell-reports="{ row }">
				<span
					v-if="row.reportCount > 0"
					class="admin-badge admin-badge--report"
					:class="{ 'admin-badge--report-pending': row.unhandledReportCount > 0 }"
				>
					{{ row.unhandledReportCount > 0 ? `${row.unhandledReportCount}건 대기` : `${row.reportCount}건 처리됨` }}
				</span>
				<span v-else class="admin-guestbook__none">-</span>
			</template>

			<template #cell-createdAt="{ value }">
				{{ formatDateTime(value) }}
			</template>
		</AdminDataGrid>

		<AdminPagination :page="page" :total-pages="totalPages" @update:page="changePage" />

		<AdminGuestbookDetailModal
			:entry-id="detailId"
			@close="closeDetail"
			@changed="onChanged"
		/>
	</div>
</template>

<style scoped>
.admin-guestbook__writer {
	display: flex;
	flex-direction: column;
	gap: 2px;
}

.admin-guestbook__writer small {
	color: var(--admin-meta);
	font-size: 11.5px;
}

.admin-guestbook__detail-button {
	align-self: flex-start;
	padding: 0;
	border: 0;
	background: transparent;
	color: inherit;
	font: inherit;
	font-weight: 700;
	text-align: start;
	text-decoration: underline;
	text-underline-offset: 2px;
	overflow-wrap: anywhere;
	cursor: pointer;
}

.admin-guestbook__detail-button:focus-visible {
	outline: 2px solid var(--admin-accent);
	outline-offset: 2px;
}

.admin-guestbook__content {
	display: flex;
	flex-direction: column;
	gap: 6px;
	min-width: 0;
}

.admin-guestbook__flags {
	display: flex;
	flex-wrap: wrap;
	gap: 4px;
}

.admin-guestbook__flags:empty {
	display: none;
}

/* 표 한 줄이 글 하나라 두 줄까지만 보인다. 전체는 상세 창에서 읽는다 */
.admin-guestbook__text {
	display: -webkit-box;
	overflow: hidden;
	-webkit-box-orient: vertical;
	-webkit-line-clamp: 2;
	line-height: 1.6;
	white-space: pre-line;
	overflow-wrap: anywhere;
}

.admin-guestbook__purged,
.admin-guestbook__none {
	color: var(--admin-meta);
}
</style>
