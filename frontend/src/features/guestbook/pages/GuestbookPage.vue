<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';

import CommentActions from '../../post/components/CommentActions.vue';
import CommentComposer from '../../post/components/CommentComposer.vue';
import CommentEditForm from '../../post/components/CommentEditForm.vue';
import CommentReportDialog from '../../post/components/CommentReportDialog.vue';
import {
	GUESTBOOK_MAX_LENGTH,
	createGuestbookEntry,
	deleteGuestbookEntry,
	deleteGuestbookReply,
	getGuestbook,
	reportGuestbookEntry,
	saveGuestbookReply,
	updateGuestbookEntry,
} from '../api/guestbookApi';
import { ensureMemberSession, signOutMember, useMemberAuth } from '../../member/data/memberAuthStore';
import { rememberReturnPath } from '../../member/data/memberReturnPath';
import { notifyError, notifySuccess } from '../../../shared/toast/toastStore';
import { formatSeoulDateTime } from '../../../shared/time/seoulTime';

/**
 * 방명록.
 *
 * <p>글 댓글과 같은 모양으로 그린다. 같은 블로그 안에서 말을 남기는 자리가 두 벌의 생김새를
 * 가지면 어느 쪽이 무엇인지 다시 배워야 한다. 다른 점은 셋이다 — 비밀글이 있고, 답글은 운영자만
 * 하나 달며, 이어 붙이지 않고 쪽으로 넘긴다.</p>
 */
const PLACEHOLDER = '다녀가신 흔적을 남겨 주세요. 짧은 인사도 반갑습니다.';
const SKELETON_ROWS = 3;
// 글 목록과 같은 묶음 크기. 쪽 번호가 밀리지 않고 자리가 고정된다
const BLOCK_SIZE = 10;

const route = useRoute();
const router = useRouter();
const { member, isSignedIn, sessionResolved } = useMemberAuth();
const isAdmin = computed(() => member.value?.role === 'ROLE_ADMIN');

const entries = ref([]);
const totalElements = ref(0);
const totalPages = ref(0);
const maxLength = ref(GUESTBOOK_MAX_LENGTH);
const loading = ref(true);
const loaded = ref(false);
const loadError = ref('');

const page = computed(() => {
	const number = Number(route.query.page);
	return Number.isInteger(number) && number > 0 ? number : 1;
});

const blockStart = computed(() => Math.floor((page.value - 1) / BLOCK_SIZE) * BLOCK_SIZE + 1);
const blockEnd = computed(() => Math.min(blockStart.value + BLOCK_SIZE - 1, totalPages.value));
const pageNumbers = computed(() => {
	const numbers = [];
	for (let number = blockStart.value; number <= blockEnd.value; number += 1) {
		numbers.push(number);
	}
	return numbers;
});

let controller = null;
let sessionGeneration = 0;
let isSessionReady = false;
let isActive = true;

// 같은 계정으로 돌아와도 이전 로그인에서 시작한 응답은 새 화면에 적용하지 않는다.
function captureSession() {
	const generation = sessionGeneration;
	const memberId = member.value?.id ?? null;
	return () => isActive && generation === sessionGeneration && memberId === (member.value?.id ?? null);
}

// 알림으로 찾아온 글. 강조해서 어느 글인지 보이게 한다
const targetId = ref(null);
const targetMessage = ref('');
// 서버가 골라 준 쪽을 주소에 적을 때 그 바뀜으로 다시 받지 않게 한 번 건너뛴다
let skipPageWatch = false;

async function load(entryId = null) {
	if (!isActive) {
		return;
	}
	const isCurrentSession = captureSession();
	controller?.abort();
	const current = new AbortController();
	controller = current;
	loading.value = true;
	loadError.value = '';

	if (entryId === null) {
		targetId.value = null;
		targetMessage.value = '';
	}

	try {
		const result = await getGuestbook({ page: page.value, entryId }, { signal: current.signal });
		if (controller !== current || !isCurrentSession()) {
			return;
		}

		// 범위를 벗어난 빈 쪽은 건너뛰고 마지막 유효한 쪽을 받을 때까지 현재 목록을 유지한다.
		if (entryId === null && result.items.length === 0 && result.totalPages > 0 && page.value > result.totalPages) {
			await router.replace({ query: { ...route.query, page: String(result.totalPages) } });
			return;
		}

		entries.value = result.items;
		totalElements.value = result.totalElements;
		totalPages.value = result.totalPages;
		maxLength.value = result.maxLength;
		loaded.value = true;

		if (entryId !== null) {
			await revealTarget(entryId, result.page);
		}
	} catch (error) {
		if (controller !== current || !isCurrentSession() || error?.name === 'AbortError') {
			return;
		}
		loadError.value = '방명록을 불러오지 못했습니다. 잠시 뒤에 다시 시도해 주세요.';
	} finally {
		if (controller === current && isCurrentSession()) {
			loading.value = false;
		}
	}
}

// '다시 시도'는 누르면 load 가 오류를 비우는 즉시 그 줄과 함께 사라져 초점이 문서로 떨어진다(첫 조회 실패와 다른 쪽 실패 둘 다).
// 댓글 목록과 같은 규칙으로, 누른 단추가 초점을 잃었을 때만 받는 동안 방명록 영역이 초점을 맡고
// 다시 실패하면 새 '다시 시도'로, 성공하면 방명록 제목으로(알림으로 찾아온 글을 드러냈으면 그 글로) 넘긴다.
// 그사이 사용자가 옮긴 초점에는 손대지 않는다. 목록만 감싼 요소가 없어 이미 aria-busy 를 단 main 이 맡는다.
// 단위 시험은 이 스크립트를 nextTick·document 없이 돌리고 load 도 부르므로 둘은 '다시 시도'를 누른 뒤에만 쓴다
const guestbookRegion = ref(null);
const guestbookTitle = ref(null);
const listRetryButton = ref(null);
const isRegionHoldingFocus = ref(false);
// 초점을 넘겨받은 대상 글. 모든 글이 마우스 클릭에도 초점을 받지 않도록 넘겨받은 동안 그 글에만 tabindex 를 준다.
// 다음 조회가 대상(targetId)을 비우면 blur 없이 사라진 경우에도 tabindex 가 남지 않는다
const entryHoldingFocusId = ref(null);
let isRetryFocusPending = false;

// 템플릿의 분기와 같은 순서로 판단한다
const listState = computed(() => {
	if (loading.value) {
		return 'loading';
	}
	return loadError.value ? 'error' : 'ready';
});

function isFocusLost() {
	return document.activeElement === null || document.activeElement === document.body;
}

async function retryLoad(event) {
	isRetryFocusPending = document.activeElement === event.currentTarget;
	void load(toId(route.query.entry));
	await nextTick();
	// 다시 받기로 이어지지 않았다면 나중의 다른 조회에서 초점을 옮기지 않는다
	if (listState.value !== 'loading') {
		isRetryFocusPending = false;
	}
}

function releaseRegionFocus() {
	isRegionHoldingFocus.value = false;
}

function releaseEntryFocus() {
	entryHoldingFocusId.value = null;
}

watch(listState, async (next) => {
	if (!isRetryFocusPending) {
		return;
	}
	if (next === 'loading') {
		if (!isFocusLost()) {
			isRetryFocusPending = false;
			return;
		}
		isRegionHoldingFocus.value = true;
		await nextTick();
		if (isFocusLost()) {
			guestbookRegion.value?.focus({ preventScroll: true });
		}
		// 그사이 사용자가 초점을 옮겼거나 화면을 떠났으면 임시 초점 자리를 남기지 않는다
		if (!guestbookRegion.value || document.activeElement !== guestbookRegion.value) {
			isRegionHoldingFocus.value = false;
			isRetryFocusPending = false;
		}
		return;
	}
	isRetryFocusPending = false;
	if (!guestbookRegion.value || document.activeElement !== guestbookRegion.value) {
		return;
	}
	if (next === 'error') {
		listRetryButton.value?.focus({ preventScroll: true });
		return;
	}
	// 알림으로 찾아온 글을 드러낸 성공이면 라우터가 그 글까지 스크롤했다. 화면 밖 제목이 초점을 받으면
	// 다음 Tab 에 화면이 맨 위로 뛰어 그 글이 사라지므로 그 글이 초점을 받는다
	const entryId = targetId.value;
	if (entryId !== null) {
		entryHoldingFocusId.value = entryId;
		await nextTick();
		// tabindex 를 그리는 동안 사용자가 초점을 옮겼거나 화면을 떠났으면 그대로 둔다
		if (document.activeElement !== guestbookRegion.value) {
			entryHoldingFocusId.value = null;
			return;
		}
		document.getElementById(`guestbook-${entryId}`)?.focus({ preventScroll: true });
		if (document.activeElement !== guestbookRegion.value) {
			return;
		}
		// 그 글을 찾지 못했으면 제목으로 보낸다
		entryHoldingFocusId.value = null;
	}
	guestbookTitle.value?.focus({ preventScroll: true });
}, { flush: 'post' });

/**
 * 알림으로 찾아온 글을 보인다. 오래된 글은 뒤쪽에 있어서 몇 쪽인지는 서버가 골라 준다.
 * 지웠거나 가려져 못 찾으면 그렇다고 말한다 — 첫 쪽만 보이면 왜 없는지 알 수 없다.
 */
async function revealTarget(entryId, resultPage) {
	const found = entries.value.some((entry) => entry.id === entryId);
	targetId.value = found ? entryId : null;
	targetMessage.value = found ? '' : '알림의 방명록 글을 찾을 수 없습니다. 지워졌거나 가려진 글일 수 있습니다.';

	skipPageWatch = resultPage !== page.value;
	// 해시를 주면 라우터가 그 글이 그려지기를 기다렸다가 헤더에 가리지 않게 옮겨 준다
	await router.replace({
		query: { ...queryForPage(resultPage), entry: undefined },
		hash: found ? `#guestbook-${entryId}` : '',
	});
}

onMounted(async () => {
	// 로그인 확인을 기다렸다 받는다. 먼저 받으면 내 비밀글이 가려진 채 한 번 그려졌다가 다시 바뀐다
	await ensureMemberSession();
	if (!isActive) {
		return;
	}
	isSessionReady = true;
	await load(toId(route.query.entry));
});

onBeforeUnmount(() => {
	isActive = false;
	sessionGeneration += 1;
	controller?.abort();
	controller = null;
});

watch(page, () => {
	if (skipPageWatch) {
		skipPageWatch = false;
		return;
	}
	load();
});

// 방명록을 보던 중에 알림을 눌러도 다시 찾는다. 쪽 감시보다 뒤에 두어야 이 요청이 마지막으로 남는다
watch(() => route.query.entry, (value) => {
	const entryId = toId(value);
	if (entryId !== null && isSessionReady) {
		load(entryId);
	}
});

// 로그인·로그아웃·계정 교체로 사람이 바뀌면 읽을 수 있는 비밀글과 내 글 표시가 달라진다
watch(() => member.value?.id ?? null, (next, previous) => {
	if (next === previous) {
		return;
	}
	sessionGeneration += 1;
	controller?.abort();
	controller = null;
	entries.value = [];
	totalElements.value = 0;
	totalPages.value = 0;
	maxLength.value = GUESTBOOK_MAX_LENGTH;
	loaded.value = false;
	loadError.value = '';
	targetId.value = null;
	targetMessage.value = '';
	skipPageWatch = false;
	resetForms();
	if (isSessionReady) {
		load(toId(route.query.entry));
	}
}, { flush: 'sync' });

function queryForPage(number) {
	return { ...route.query, page: number > 1 ? String(number) : undefined };
}

function toId(value) {
	const id = Number(value);
	return Number.isInteger(id) && id > 0 ? id : null;
}

function avatarInitial(name) {
	return Array.from(name ?? '')[0] ?? '';
}

function goToLogin() {
	// 제공자 화면을 다녀오면 라우터 상태가 남지 않는다. 적어 두지 않으면 돌아왔을 때 홈으로 떨어진다
	rememberReturnPath(route.fullPath);
	router.push({ name: 'member-login' });
}

const draft = ref('');
const secret = ref(false);
const submitting = ref(false);
const formError = ref('');

async function submit() {
	const content = draft.value.trim();
	if (!content) {
		formError.value = '방명록 내용을 입력해 주세요.';
		return;
	}
	if (submitting.value) {
		return;
	}

	submitting.value = true;
	formError.value = '';
	const isCurrent = captureSession();

	try {
		await createGuestbookEntry({ content, secret: secret.value });
		if (!isCurrent()) {
			return;
		}
		draft.value = '';
		secret.value = false;
		notifySuccess('방명록을 남겼습니다.');

		// 새 글은 1쪽 맨 위에 붙는다. 다른 쪽을 보던 중이면 그리로 옮긴다
		if (page.value === 1) {
			await load();
		} else {
			await router.push({ query: queryForPage(1) });
		}
	} catch (error) {
		if (isCurrent()) {
			formError.value = error?.message ?? '방명록을 남기지 못했습니다. 잠시 뒤에 다시 시도해 주세요.';
		}
	} finally {
		if (isCurrent()) {
			submitting.value = false;
		}
	}
}

const signingOut = ref(false);

async function signOut() {
	if (signingOut.value) {
		return;
	}
	signingOut.value = true;
	const isCurrent = captureSession();

	try {
		await signOutMember();
	} catch {
		if (isCurrent()) {
			notifyError('로그아웃을 확인하지 못했습니다. 다시 시도해 주세요.');
		}
		return;
	} finally {
		if (isCurrent()) {
			signingOut.value = false;
		}
	}

	// 로그아웃한 사람 이름으로 올라갈 글이 칸에 남아 있으면 안 된다
	if (isCurrent()) {
		draft.value = '';
		secret.value = false;
	}
}

const editingId = ref(null);
const editDraft = ref('');
const editSecret = ref(false);
const editPending = ref(false);
const editError = ref('');
const deletingId = ref(null);
const deletePending = ref(false);
const actionError = ref('');

function startEdit(entry) {
	editingId.value = entry.id;
	editDraft.value = entry.content;
	editSecret.value = entry.secret;
	editError.value = '';
	deletingId.value = null;
}

function cancelEdit() {
	editingId.value = null;
}

const editForm = ref(null);

// 내 글의 '수정'을 누르면 그 단추가 수정 폼으로 바뀌며 사라져 초점이 문서로 떨어진다(공개 댓글 수정 폼과 같다).
// 열린 폼의 입력란으로 옮긴다
function openEdit(entry) {
	startEdit(entry);
	focusOpenedForm(editForm, () => editingId.value === entry.id);
}

// v-for 안의 ref는 배열이지만 열린 폼은 하나다. 그려지기 전에 다른 대상을 열었거나 닫았으면 손대지 않는다
function focusOpenedForm(formRef, isStillOpen) {
	if (!isStillOpen()) {
		return;
	}
	nextTick(() => {
		if (!isStillOpen()) {
			return;
		}
		const form = Array.isArray(formRef.value) ? formRef.value[0] : formRef.value;
		form?.focus();
	});
}

async function saveEdit(entry) {
	const content = editDraft.value.trim();
	if (!content || editPending.value) {
		return;
	}

	editPending.value = true;
	editError.value = '';
	const isCurrent = captureSession();

	try {
		await updateGuestbookEntry(entry.id, { content, secret: editSecret.value });
		if (!isCurrent()) {
			return;
		}
		// 다시 받지 않고 자리에서 바꾼다. 다시 받으면 읽던 위치가 튄다
		if (entry.content !== content) {
			entry.edited = true;
		}
		entry.content = content;
		entry.secret = editSecret.value;
		editingId.value = null;
	} catch (error) {
		if (isCurrent()) {
			editError.value = error?.message ?? '고치지 못했습니다. 잠시 뒤에 다시 시도해 주세요.';
		}
	} finally {
		if (isCurrent()) {
			editPending.value = false;
		}
	}
}

function askDelete(entry) {
	deletingId.value = entry.id;
	editingId.value = null;
	actionError.value = '';
}

function cancelDelete() {
	deletingId.value = null;
}

async function confirmDelete(entry) {
	if (deletePending.value) {
		return;
	}
	deletePending.value = true;
	actionError.value = '';
	const isCurrent = captureSession();

	try {
		await deleteGuestbookEntry(entry.id);
		if (!isCurrent()) {
			return;
		}
		entries.value = entries.value.filter((item) => item.id !== entry.id);
		deletingId.value = null;
		notifySuccess('방명록 글을 지웠습니다.');
		await load();
	} catch (error) {
		if (isCurrent()) {
			actionError.value = error?.message ?? '지우지 못했습니다. 잠시 뒤에 다시 시도해 주세요.';
		}
	} finally {
		if (isCurrent()) {
			deletePending.value = false;
		}
	}
}

const reportTarget = ref(null);
const reportPending = ref(false);
const reportError = ref('');
const reportDone = ref('');

function openReport(entry) {
	if (!isSignedIn.value) {
		goToLogin();
		return;
	}
	reportTarget.value = entry;
	reportError.value = '';
	reportDone.value = '';
}

function closeReport() {
	reportTarget.value = null;
	reportError.value = '';
}

async function submitReport({ reason, detail }) {
	const target = reportTarget.value;
	if (!target || reportPending.value) {
		return;
	}

	reportPending.value = true;
	reportError.value = '';
	const isCurrent = captureSession();

	try {
		await reportGuestbookEntry(target.id, { reason, detail });
		if (!isCurrent()) {
			return;
		}
		target.reportedByMe = true;
		closeReport();
		reportDone.value = '신고를 접수했습니다. 확인 뒤 처리하겠습니다.';
		notifySuccess('신고가 접수되었습니다.');
	} catch (error) {
		if (isCurrent()) {
			reportError.value = error?.message ?? '신고하지 못했습니다. 잠시 뒤에 다시 시도해 주세요.';
		}
	} finally {
		if (isCurrent()) {
			reportPending.value = false;
		}
	}
}

// ── 운영자 답글 ─────────────────────────
// 화면의 운영자 판단은 단추를 보여 줄지 정하는 데만 쓴다. 실제로 막는 것은 서버다

const replyTargetId = ref(null);
const replyDraft = ref('');
const replyError = ref('');
const deletingReplyId = ref(null);
const savingReplyIds = ref(new Set());
const deletingReply = ref(false);
const replyPending = computed(() => deletingReply.value || savingReplyIds.value.has(replyTargetId.value));
const replyMutationPending = computed(() => deletingReply.value || savingReplyIds.value.size > 0);
let replyFormGeneration = 0;

function openReply(entry) {
	replyFormGeneration += 1;
	replyTargetId.value = entry.id;
	replyDraft.value = entry.reply?.content ?? '';
	replyError.value = '';
	deletingReplyId.value = null;
}

function cancelReply() {
	replyFormGeneration += 1;
	replyTargetId.value = null;
}

const replyEditForm = ref(null);

// 운영자 답글의 '수정'도 같은 이유로 입력란으로 옮긴다. 새 답글을 여는 '답글'은 그 단추가 남아
// 초점을 잃지 않으므로 openReply 를 그대로 쓴다
function openReplyEdit(entry) {
	openReply(entry);
	focusOpenedForm(replyEditForm, () => replyTargetId.value === entry.id);
}

async function saveReply(entry) {
	const content = replyDraft.value.trim();
	if (!content || replyPending.value) {
		return;
	}

	const generation = replyFormGeneration;
	savingReplyIds.value.add(entry.id);
	replyError.value = '';
	const isCurrent = captureSession();

	try {
		await saveGuestbookReply(entry.id, content);
		if (!isCurrent()) {
			return;
		}
		const now = new Date().toISOString();
		entry.reply = {
			author: member.value?.nickname ?? '',
			content,
			repliedAt: formatSeoulDateTime(now),
			repliedAtIso: now,
		};
		// 저장은 원래 글에 반영하고, 그사이 다시 연 폼의 초안과 오류는 보존한다.
		if (generation === replyFormGeneration) {
			cancelReply();
			notifySuccess('답글을 남겼습니다.');
		}
	} catch (error) {
		if (isCurrent() && generation === replyFormGeneration) {
			replyError.value = error?.message ?? '답글을 남기지 못했습니다. 잠시 뒤에 다시 시도해 주세요.';
		}
	} finally {
		if (isCurrent()) {
			savingReplyIds.value.delete(entry.id);
		}
	}
}

// '지우기'는 보내는 동안에도 초점을 지키려고 disabled 대신 aria-disabled 를 쓴다. 그사이 누른 것은 이 가드가 막는다
async function confirmDeleteReply(entry) {
	if (replyMutationPending.value) {
		return;
	}
	deletingReply.value = true;
	actionError.value = '';
	const isCurrent = captureSession();

	try {
		await deleteGuestbookReply(entry.id);
		if (!isCurrent()) {
			return;
		}
		entry.reply = null;
		deletingReplyId.value = null;
	} catch (error) {
		if (isCurrent()) {
			actionError.value = error?.message ?? '답글을 지우지 못했습니다. 잠시 뒤에 다시 시도해 주세요.';
		}
	} finally {
		if (isCurrent()) {
			deletingReply.value = false;
		}
	}
}

const replyDeleteButtons = ref([]);
const replyDeleteCancelButtons = ref([]);

// 답글 '삭제'로 확인 줄을 열거나 '취소'로 닫으면 누른 단추가 v-if 로 사라져 초점이 문서로 떨어진다(공개 댓글 확인 줄과 같다).
// 누른 단추에 초점이 있었고 바뀐 뒤에도 초점을 잃은 채일 때만 같은 줄의 새 단추로 옮긴다.
// 열 때는 '지우기'가 아닌 '취소'로 보내, Enter 를 한 번 더 눌러도 지워지지 않게 한다
async function askDeleteReply(entry, event) {
	const row = event.currentTarget.parentElement;
	const hadFocus = document.activeElement === event.currentTarget;
	deletingReplyId.value = entry.id;
	await nextTick();
	if (hadFocus && deletingReplyId.value === entry.id) {
		focusLostWithinRow(row, replyDeleteCancelButtons.value);
	}
}

async function cancelDeleteReply(entry, event) {
	const row = event.currentTarget.parentElement;
	const hadFocus = document.activeElement === event.currentTarget;
	deletingReplyId.value = null;
	await nextTick();
	if (hadFocus && deletingReplyId.value !== entry.id) {
		focusLostWithinRow(row, replyDeleteButtons.value);
	}
}

// v-for 안의 ref 는 모든 글의 단추를 담으므로, 열고 닫아도 그대로 남는 그 글의 단추 줄 안에서 고른다
function focusLostWithinRow(row, buttons) {
	const active = document.activeElement;
	if (active !== null && active !== document.body) {
		return;
	}
	buttons.find(button => row.contains(button))?.focus();
}

function canReply(entry) {
	return isAdmin.value && entry.readable && !entry.hiddenByAdmin && !entry.reply;
}

function resetForms() {
	draft.value = '';
	secret.value = false;
	submitting.value = false;
	formError.value = '';
	signingOut.value = false;
	editingId.value = null;
	editDraft.value = '';
	editSecret.value = false;
	editPending.value = false;
	editError.value = '';
	deletingId.value = null;
	deletePending.value = false;
	replyTargetId.value = null;
	replyDraft.value = '';
	savingReplyIds.value.clear();
	deletingReply.value = false;
	replyError.value = '';
	deletingReplyId.value = null;
	closeReport();
	reportPending.value = false;
	reportDone.value = '';
	actionError.value = '';
}
</script>

<template>
	<main
		ref="guestbookRegion"
		class="public-shell__main guestbook"
		:aria-busy="loading"
		:tabindex="isRegionHoldingFocus ? -1 : undefined"
		@blur="releaseRegionFocus"
	>
		<div class="guestbook__inner">
			<header class="guestbook__head">
				<h1 ref="guestbookTitle" class="guestbook__title" tabindex="-1">방명록</h1>
				<span v-if="!loaded" class="ui-skeleton guestbook__count-skeleton" aria-hidden="true"></span>
				<p v-else class="guestbook__count">{{ totalElements }}개</p>
				<p class="guestbook__note">로그인한 회원만 남길 수 있고, 비밀글은 쓴 사람과 운영자만 봅니다.</p>
			</header>

			<!-- 로그인 확인이 끝나기 전에는 쓰는 칸 자리만 잡아 둔다. 로그인 단추가 먼저 보였다 바뀌면 누른 사람이 헛걸음한다 -->
			<div v-if="!sessionResolved" class="comments__form-skeleton guestbook__form-skeleton" aria-hidden="true">
				<span class="ui-skeleton ui-skeleton--circle"></span>
				<span class="ui-skeleton"></span>
			</div>
			<!-- 빈 칸을 보여 주고 누른 뒤에 막으면 쓴 글이 날아간다. 처음부터 로그인으로 보낸다 -->
			<div v-else-if="!isSignedIn" class="comment-signin">
				<p class="comment-signin__text">방명록을 남기려면 로그인이 필요합니다.</p>
				<button class="ui-button ui-button--accent" type="button" @click="goToLogin">
					로그인하고 남기기
				</button>
			</div>
			<CommentComposer
				v-else
				v-model="draft"
				:member="member"
				:placeholder="PLACEHOLDER"
				:max-length="maxLength"
				:pending="submitting"
				:error="formError"
				@submit="submit"
				@signout="signOut"
			>
				<template #options>
					<label class="guestbook-secret">
						<input v-model="secret" type="checkbox" />
						<span>비밀글</span>
					</label>
				</template>
			</CommentComposer>

			<p v-if="targetMessage" class="comments__report-done" role="status">{{ targetMessage }}</p>
			<p v-if="actionError" class="comment-reaction__error" role="alert">{{ actionError }}</p>
			<p v-if="reportDone" class="comments__report-done" role="status">{{ reportDone }}</p>

			<div v-if="!loaded && loadError" class="comments__feedback guestbook__feedback">
				<p class="comment-reaction__error" role="alert">{{ loadError }}</p>
				<button ref="listRetryButton" type="button" class="ui-button" :disabled="loading" @click="retryLoad">다시 시도</button>
			</div>

			<div v-else-if="!loaded || (loading && entries.length === 0)" class="guestbook__skeleton" aria-hidden="true">
				<div v-for="index in SKELETON_ROWS" :key="index" class="comments__row-skeleton">
					<span class="ui-skeleton ui-skeleton--circle"></span>
					<div>
						<span class="ui-skeleton"></span>
						<span class="ui-skeleton"></span>
						<span class="ui-skeleton"></span>
					</div>
				</div>
			</div>

			<template v-else>
				<!-- 위의 첫 조회 실패 줄과 함께 그려지지 않으므로 같은 ref 를 쓴다 -->
				<div v-if="loadError" class="comments__feedback guestbook__feedback">
					<p class="comment-reaction__error" role="alert">{{ loadError }}</p>
					<button ref="listRetryButton" type="button" class="ui-button" :disabled="loading" @click="retryLoad">다시 시도</button>
				</div>

				<p v-if="entries.length === 0 && totalElements === 0 && !loadError" class="guestbook__empty">
					아직 남겨진 글이 없습니다. 첫 인사를 남겨 주세요.
				</p>

				<ul v-else-if="entries.length > 0" class="comment-list guestbook__list" :class="{ 'guestbook__list--refreshing': loading }">
					<li
						v-for="entry in entries"
						:id="`guestbook-${entry.id}`"
						:key="entry.id"
						class="comment guestbook-entry"
						:class="{ 'guestbook-entry--target': entry.id === targetId }"
						:tabindex="entry.id === entryHoldingFocusId && entry.id === targetId ? -1 : undefined"
						@blur="releaseEntryFocus"
					>
						<div class="comment__main">
							<span
								class="comment-avatar"
								:class="{ 'comment-avatar--author': entry.writtenByAdmin }"
								aria-hidden="true"
							>{{ avatarInitial(entry.author) }}</span>

							<div class="comment__content">
								<div class="comment__meta">
									<span class="comment__author">{{ entry.author }}</span>
									<span v-if="entry.writtenByAdmin" class="comment__badge">운영자</span>
									<span v-if="entry.secret" class="guestbook-entry__secret">비밀글</span>
									<time class="comment__time" :datetime="entry.createdAtIso">{{ entry.createdAt }}</time>
									<span v-if="entry.edited" class="comment__edited">수정됨</span>
								</div>

								<!-- 가린 사람에게 "삭제" 라고 하면 자기가 지운 줄 안다. 나에게만 보인다는 것도 같이 말한다 -->
								<p v-if="entry.hiddenByAdmin" class="comment__text comment__text--deleted">
									운영자가 가린 글입니다. 나에게만 보입니다.
								</p>
								<!-- 본문은 서버가 처음부터 비워서 준다. 여기서는 그 자리를 설명만 한다 -->
								<p v-else-if="!entry.readable" class="comment__text comment__text--deleted">
									비밀글입니다. 쓴 사람과 운영자만 볼 수 있습니다.
								</p>
								<CommentEditForm
									v-else-if="editingId === entry.id"
									ref="editForm"
									v-model="editDraft"
									:max-length="maxLength"
									:rows="3"
									label="방명록 고치기"
									:pending="editPending"
									:error="editError"
									@save="saveEdit(entry)"
									@cancel="cancelEdit"
								>
									<template #options>
										<label class="guestbook-secret guestbook-secret--edit">
											<input v-model="editSecret" type="checkbox" />
											<span>비밀글</span>
										</label>
									</template>
								</CommentEditForm>
								<p v-else class="comment__text guestbook-entry__text">{{ entry.content }}</p>

								<CommentActions
									v-if="entry.readable"
									:comment="entry"
									:signed-in="isSignedIn"
									:reactions="false"
									:replyable="canReply(entry)"
									subject="방명록 글"
									:editing="editingId === entry.id"
									:deleting="deletingId === entry.id"
									:delete-pending="deletePending"
									@reply="openReply(entry)"
									@report="openReport(entry)"
									@edit="openEdit(entry)"
									@ask-delete="askDelete(entry)"
									@confirm-delete="confirmDelete(entry)"
									@cancel-delete="cancelDelete"
								/>
							</div>
						</div>

						<div v-if="entry.reply || replyTargetId === entry.id" class="comment__replies">
							<div v-if="entry.reply" class="reply guestbook-reply">
								<span class="comment-avatar comment-avatar--author" aria-hidden="true">
									{{ avatarInitial(entry.reply.author) }}
								</span>
								<div class="comment__content">
									<div class="comment__meta">
										<span class="comment__author">{{ entry.reply.author }}</span>
										<span class="comment__badge">운영자</span>
										<time class="comment__time" :datetime="entry.reply.repliedAtIso">{{ entry.reply.repliedAt }}</time>
									</div>
									<CommentEditForm
										v-if="replyTargetId === entry.id"
										ref="replyEditForm"
										v-model="replyDraft"
										:max-length="maxLength"
										:rows="2"
										label="답글 고치기"
										:pending="replyPending"
										:error="replyError"
										@save="saveReply(entry)"
										@cancel="cancelReply"
									/>
									<p v-else class="comment__text guestbook-entry__text">{{ entry.reply.content }}</p>

									<div v-if="isAdmin && replyTargetId !== entry.id" class="comment__actions">
										<template v-if="deletingReplyId === entry.id">
											<span class="comment__confirm">답글을 지울까요?</span>
											<button
												class="comment__action comment__action--danger"
												type="button"
												:aria-disabled="replyMutationPending"
												@click="confirmDeleteReply(entry)"
											>{{ deletingReply ? '지우는 중…' : '지우기' }}</button>
											<button
												ref="replyDeleteCancelButtons"
												class="comment__action"
												type="button"
												@click="cancelDeleteReply(entry, $event)"
											>취소</button>
										</template>
										<template v-else>
											<button class="comment__action" type="button" @click="openReplyEdit(entry)">수정</button>
											<button
												ref="replyDeleteButtons"
												class="comment__action"
												type="button"
												@click="askDeleteReply(entry, $event)"
											>삭제</button>
										</template>
									</div>
								</div>
							</div>

							<form
								v-else
								class="reply-form"
								@submit.prevent="saveReply(entry)"
							>
								<label class="reply-form__target" :for="`guestbook-reply-${entry.id}`">
									{{ entry.author }} 님에게 답글 쓰는 중
								</label>
								<textarea
									:id="`guestbook-reply-${entry.id}`"
									v-model="replyDraft"
									class="reply-form__input"
									:maxlength="maxLength"
									rows="2"
								></textarea>
								<div class="reply-form__footer">
									<span class="comment-form__counter">{{ replyDraft.length }} / {{ maxLength }}</span>
									<div class="comment-form__actions">
										<button class="ui-button" type="button" @click="cancelReply">취소</button>
										<button
											class="ui-button ui-button--accent"
											type="submit"
											:disabled="replyDraft.trim() === ''"
											:aria-disabled="replyPending"
										>{{ replyPending ? '등록 중' : '답글 등록' }}</button>
									</div>
								</div>
								<p v-if="replyError" class="comment-form__error" role="alert">{{ replyError }}</p>
							</form>
						</div>
					</li>
				</ul>

				<nav v-if="totalPages > 1" class="post-pager" aria-label="방명록 페이지">
					<RouterLink
						v-if="blockStart > 1"
						class="post-pager__button"
						:to="{ query: queryForPage(blockStart - 1) }"
					>‹ 이전 {{ BLOCK_SIZE }}쪽</RouterLink>
					<RouterLink
						v-for="number in pageNumbers"
						:key="number"
						class="post-pager__number"
						:class="{ 'post-pager__number--active': number === page }"
						:aria-current="number === page ? 'page' : undefined"
						:to="{ query: queryForPage(number) }"
					>{{ number }}</RouterLink>
					<RouterLink
						v-if="blockEnd < totalPages"
						class="post-pager__button"
						:to="{ query: queryForPage(blockEnd + 1) }"
					>다음 {{ BLOCK_SIZE }}쪽 ›</RouterLink>
				</nav>
			</template>
		</div>

		<CommentReportDialog
			:open="reportTarget !== null"
			:target="reportTarget?.author ?? ''"
			subject="방명록 글"
			:pending="reportPending"
			:error="reportError"
			@submit="submitReport"
			@close="closeReport"
		/>
	</main>
</template>

<style scoped>
/* 운영자 새 답글의 '답글 등록'은 보내는 동안에도 초점을 지키려고 aria-disabled 를 쓴다(누름은 saveReply 가 막는다).
	 모습은 disabled 와 같게 둔다: .ui-button:disabled 의 흐림·커서, disabled 에도 걸리는 .ui-button:hover 의 테두리 */
.reply-form .ui-button[aria-disabled='true'] {
	cursor: wait;
	opacity: 0.55;
}

.reply-form .ui-button--accent[aria-disabled='true']:hover {
	border-color: var(--accent);
	background: var(--accent-strong);
}

/* 운영자 답글의 '지우기'도 같은 이유로 aria-disabled 를 쓴다(누름은 confirmDeleteReply 가 막는다).
	 모습은 disabled 와 같게 둔다: _post.scss 의 .comment__action:disabled 굵기 */
.guestbook-reply .comment__action[aria-disabled='true'] {
	font-weight: 600;
}

/* 목록을 다시 받은 뒤 초점을 이어받는 제목. 공개 홈 제목과 같은 테두리로 자리를 보인다 */
.guestbook__title:focus-visible {
	outline: 2px solid var(--accent);
	outline-offset: 4px;
}
</style>
