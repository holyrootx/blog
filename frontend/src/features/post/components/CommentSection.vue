<script setup>
import { computed, nextTick, onBeforeUnmount, ref, toRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import CommentComposer from './CommentComposer.vue';
import CommentActions from './CommentActions.vue';
import CommentEditForm from './CommentEditForm.vue';
import CommentReportDialog from './CommentReportDialog.vue';
import { useCommentFeed } from '../composables/useCommentFeed';
import { useCommentTarget } from '../composables/useCommentTarget';
import { useCommentComposer } from '../composables/useCommentComposer';
import { useCommentManagement } from '../composables/useCommentManagement';
import { useCommentFeedback } from '../composables/useCommentFeedback';
import { signOutMember, useMemberAuth } from '../../member/data/memberAuthStore';
import { dismissToast, notifyError } from '../../../shared/toast/toastStore';
import { rememberReturnPath } from '../../member/data/memberReturnPath';
import { getAuthenticationGeneration } from '../../../shared/api/blogApiClient';

const props = defineProps({
	postId: {
		type: [Number, String],
		required: true,
	},
	comments: {
		type: Object,
		required: true,
	},
	initialLoading: {
		type: Boolean,
		default: false,
	},
	refreshing: { type: Boolean, default: false },
	loadError: { type: String, default: '' },
});
const emit = defineEmits(['reload', 'cancel-reload']);
const mutations = ref(0);
let mutationActive = true;
let mutationIdentity = null;

async function changeComment(action, ...args) {
	synchronizeMutationIdentity();
	if (!mutationActive) {
		return;
	}
	const requestedIdentity = mutationIdentity;
	// 새로고침 전에 받아 둔 목록이 방금 등록·수정·삭제한 내용을 되돌리지 않게 한다.
	emit('cancel-reload');
	mutations.value += 1;
	try {
		await action(...args);
	} finally {
		synchronizeMutationIdentity();
		if (mutationActive && requestedIdentity === mutationIdentity) {
			mutations.value -= 1;
		}
	}
}

// 답글 등록 단추는 보내는 동안에도 초점을 지키려고 aria-disabled 만 단다. 그사이 다시 누르면
// 새로고침 취소까지 다시 보내게 되므로 여기서 막는다
function submitReplyForm(commentId) {
	if (!replySubmitting.value) {
		changeComment(submitReply, commentId);
	}
}

const route = useRoute();
const router = useRouter();
const { member, isSignedIn } = useMemberAuth();
function readMutationIdentity() {
	return { postId: props.postId, memberId: member.value?.id ?? null, authentication: getAuthenticationGeneration() };
}

function synchronizeMutationIdentity() {
	if (!mutationActive) {
		return;
	}
	const next = readMutationIdentity();
	if (mutationIdentity && next.postId === mutationIdentity.postId && next.memberId === mutationIdentity.memberId
			&& next.authentication === mutationIdentity.authentication) {
		return;
	}
	mutationIdentity = next;
	mutations.value = 0;
}

mutationIdentity = readMutationIdentity();
// 이전 계정의 작업 수명은 새 목록의 새로고침과 현재 작업 수에 포함하지 않는다.
watch([() => props.postId, member, () => member.value?.id ?? null], synchronizeMutationIdentity, { flush: 'sync' });
onBeforeUnmount(() => { mutationActive = false; mutationIdentity = null; });
const composer = ref(null);
const replyInput = ref(null);
const signinBox = ref(null);
const targetStatus = ref(null);
const editForm = ref(null);
const showBottomAd = false;
const commentPlaceholder = computed(() => props.comments.placeholder ?? '');
const commentMaxLength = computed(() => props.comments.maxLength ?? 1000);
const {
	total, items, hasNext, loading, sentinel, loadMore, loadReplies, replyLoadingIds,
	loadMoreError, replyErrors,
	mergeTarget, clearTarget, pauseAutoLoad, resumeAutoLoad,
} = useCommentFeed({
	postId: toRef(props, 'postId'), comments: toRef(props, 'comments'),
});
const { targetLoading, targetMessage, targetRetryable, retryTarget } = useCommentTarget({
	postId: toRef(props, 'postId'), initialLoading: toRef(props, 'initialLoading'),
	comments: toRef(props, 'comments'), targetStatus, mergeTarget, clearTarget, pauseAutoLoad, resumeAutoLoad,
});
const {
	submitting,
	replySubmitting,
	draft,
	replyTargetId,
	replyDraft,
	formError,
	replyError,
	toggleReply,
	submitComment,
	submitReply,
} = useCommentComposer({ postId: toRef(props, 'postId'), items, total, member, replyInput });
const {
	reactionError,
	reportTarget,
	reportPending,
	reportError,
	reportDone,
	isReactionPending,
	openReport,
	closeReport,
	submitReport,
	reactToComment,
} = useCommentFeedback({ postId: toRef(props, 'postId'), member, isSignedIn, goToLogin });
const {
	editingId,
	editDraft,
	editPending,
	editError,
	deletingId,
	deletePending,
	deleteError,
	startEdit,
	cancelEdit,
	saveEdit,
	askDelete,
	cancelDelete,
	confirmDelete,
} = useCommentManagement({ postId: toRef(props, 'postId'), items, total, member });

// '수정'을 누르면 그 단추가 수정 폼으로 바뀌며 사라져 초점이 문서로 떨어진다.
// 답글 폼을 열 때처럼 열린 폼의 입력란으로 옮긴다. 그사이 다른 대상을 열었거나 닫았으면 손대지 않는다
function openEdit(target) {
	startEdit(target);
	if (editingId.value !== target.id) {
		return;
	}
	nextTick(() => {
		if (editingId.value === target.id) {
			currentEditForm()?.focus();
		}
	});
}

function currentEditForm() {
	// v-for 안의 ref는 배열이지만 열린 수정 폼은 하나다
	return Array.isArray(editForm.value) ? editForm.value[0] : editForm.value;
}

// '다시 시도'는 누르면 오류 줄과 함께 사라지고 '댓글 새로고침'은 받는 동안 disabled 가 되어 초점이 문서로 떨어진다.
// 관리자 댓글 목록과 같은 규칙으로, 누른 단추가 초점을 잃었을 때만 받는 동안 댓글 영역이 초점을 맡고
// 다시 실패하면 새 '다시 시도'로, 성공하면 공개 홈 영역처럼 제목으로 넘긴다. 그사이 사용자가 옮긴 초점에는 손대지 않는다.
// 단위 시험은 이 스크립트를 nextTick·document 없이 돌리므로 둘은 함수 안에서만 쓴다
const commentsSection = ref(null);
const commentsTitle = ref(null);
const reloadRetryButton = ref(null);
const isSectionHoldingFocus = ref(false);
// 초점을 가진 채 눌린 단추. 받는 동안만 기억한다
let pressedReloadButton = null;

// 템플릿의 분기와 같은 순서로 판단한다
const listState = computed(() => {
	if (props.initialLoading || props.refreshing) {
		return 'loading';
	}
	return props.loadError ? 'error' : 'ready';
});

function isFocusLeaving() {
	const active = document.activeElement;
	// disabled 가 된 '댓글 새로고침'의 초점은 브라우저가 다음 렌더링에서야 거두므로 이미 잃은 것으로 본다
	return active === null || active === document.body || active === pressedReloadButton;
}

async function reloadComments(event) {
	pressedReloadButton = document.activeElement === event.currentTarget ? event.currentTarget : null;
	emit('reload');
	await nextTick();
	// 다시 받기로 이어지지 않았다면 나중의 다른 조회에서 초점을 옮기지 않는다
	if (listState.value !== 'loading') {
		pressedReloadButton = null;
	}
}

function releaseSectionFocus() {
	isSectionHoldingFocus.value = false;
}

watch(listState, async (next) => {
	if (pressedReloadButton === null) {
		return;
	}
	if (next === 'loading') {
		if (!isFocusLeaving()) {
			pressedReloadButton = null;
			return;
		}
		isSectionHoldingFocus.value = true;
		await nextTick();
		if (isFocusLeaving()) {
			commentsSection.value?.focus({ preventScroll: true });
		}
		// 그사이 사용자가 초점을 옮겼거나 영역이 사라졌으면 임시 초점 자리를 남기지 않는다
		if (!commentsSection.value || document.activeElement !== commentsSection.value) {
			isSectionHoldingFocus.value = false;
			pressedReloadButton = null;
		}
		return;
	}
	pressedReloadButton = null;
	if (!commentsSection.value || document.activeElement !== commentsSection.value) {
		return;
	}
	if (next === 'error') {
		reloadRetryButton.value?.focus({ preventScroll: true });
	} else {
		commentsTitle.value?.focus({ preventScroll: true });
	}
}, { flush: 'post' });

function avatarInitial(name) {
	return Array.from(name ?? '')[0] ?? '';
}

const signingOut = ref(false);
let signOutActive = true;
let signOutRequest = null;
let signOutToast = null;
let signOutIdentity = readSignOutIdentity();

function readSignOutIdentity() {
	return { postId: props.postId, memberId: member.value?.id ?? null, authentication: getAuthenticationGeneration() };
}

function clearSignOutError() {
	if (signOutToast !== null) {
		dismissToast(signOutToast);
		signOutToast = null;
	}
}

function invalidateSignOut() {
	signOutRequest = null;
	signingOut.value = false;
}

function synchronizeSignOutIdentity() {
	if (!signOutActive) {
		return;
	}
	const next = readSignOutIdentity();
	const previous = signOutIdentity;
	if (next.postId === previous.postId && next.memberId === previous.memberId
			&& next.authentication === previous.authentication) {
		return;
	}
	signOutIdentity = next;
	clearSignOutError();
	if (signOutRequest?.identity === previous && previous.memberId !== null && next.memberId === null
			&& next.postId === previous.postId) {
		// 동기 세션 정리 뒤의 익명 상태를 기억한다. 자기 HTTP 요청의 성공을 뜻하지는 않는다.
		signOutRequest.identity = next;
		signOutRequest.confirmedAnonymous = true;
		return;
	}
	invalidateSignOut();
}

// A→B→A가 같은 틱에 끝나도 이전 A의 요청은 다시 유효해지지 않는다.
watch([() => props.postId, () => member.value?.id ?? null], ([postId, memberId]) => {
	if (postId !== signOutIdentity.postId || (memberId !== null && memberId !== signOutIdentity.memberId)) {
		invalidateSignOut();
	}
}, { flush: 'sync' });
watch([member, () => props.postId], synchronizeSignOutIdentity);
onBeforeUnmount(() => {
	signOutActive = false;
	invalidateSignOut();
	clearSignOutError();
});

function isCurrentSignOut(request) {
	synchronizeSignOutIdentity();
	return signOutActive && signOutRequest === request && request.identity === signOutIdentity;
}

async function signOut() {
	synchronizeSignOutIdentity();
	if (!signOutActive || signingOut.value) {
		return;
	}
	clearSignOutError();
	const request = { identity: signOutIdentity, confirmedAnonymous: false };
	signOutRequest = request;
	signingOut.value = true;
	try {
		await signOutMember();
		if (!isCurrentSignOut(request) || !request.confirmedAnonymous || member.value !== null) {
			return;
		}
		// 쓰던 내용은 실제로 로그아웃한 현재 요청에서만 지운다.
		draft.value = '';
		replyDraft.value = '';
		replyTargetId.value = null;

		items.value.forEach((comment) => {
			comment.likedByMe = false;
			comment.dislikedByMe = false;
			comment.replies.forEach((reply) => {
				reply.likedByMe = false;
				reply.dislikedByMe = false;
			});
		});
	} catch {
		if (isCurrentSignOut(request) && !request.confirmedAnonymous) {
			signOutToast = notifyError('로그아웃을 확인하지 못했습니다. 다시 시도해 주세요.');
		}
	} finally {
		if (isCurrentSignOut(request)) {
			invalidateSignOut();
		}
	}
}

function goToLogin() {
	// 로그인은 제공자 화면까지 다녀오는 길이라 라우터 상태가 남지 않는다.
	// 보던 글을 적어 두지 않으면 돌아왔을 때 홈으로 떨어진다
	rememberReturnPath(route.fullPath);
	router.push({ name: 'member-login' });
}

function goToLoginToReply(commentId) {
	// 돌아오면 답하려던 댓글로 바로 간다. 알림과 같은 #comment- 주소라 위치를 찾는 일은 그쪽이 맡는다
	rememberReturnPath(router.resolve({
		path: route.path,
		query: route.query,
		hash: `#comment-${commentId}`,
	}).fullPath);
	router.push({ name: 'member-login' });
}

function focusCommentInput() {
	const target = composer.value?.$el ?? signinBox.value;
	target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
	composer.value?.focus({ preventScroll: true });
}
defineExpose({ focusCommentInput });
</script>

<template>
	<section
		ref="commentsSection"
		class="comments"
		aria-labelledby="comments-title"
		:aria-busy="initialLoading || refreshing || loading"
		:tabindex="isSectionHoldingFocus ? -1 : undefined"
		@blur="releaseSectionFocus"
	>
		<div class="comments__header">
			<h2 id="comments-title" ref="commentsTitle" class="comments__title" tabindex="-1">댓글</h2>
			<span v-if="initialLoading" class="ui-skeleton comments__count-skeleton" aria-hidden="true"></span>
			<span v-else-if="!loadError || items.length" class="comments__count">{{ total }}</span>
			<span class="comments__note">이 글에 남겨진 이야기</span>
			<button type="button" class="ui-button comments__refresh" :disabled="initialLoading || refreshing || mutations > 0" @click="reloadComments">댓글 새로고침</button>
		</div>

		<div v-if="loadError" class="comments__feedback">
			<p class="comment-reaction__error" role="alert">{{ loadError }}</p>
			<button ref="reloadRetryButton" type="button" class="ui-button" :disabled="initialLoading || refreshing || mutations > 0" @click="reloadComments">다시 시도</button>
		</div>
		<p v-if="refreshing" class="comments__note" role="status">댓글을 새로 불러오는 중…</p>

		<div v-if="targetLoading || targetMessage" ref="targetStatus" role="status" tabindex="-1">
			<p v-if="targetLoading" class="comments__note">알림의 댓글을 찾고 있습니다.</p>
			<p v-else class="comment-reaction__error">{{ targetMessage }}</p>
			<button v-if="targetRetryable" type="button" class="ui-button" :aria-disabled="targetLoading" @click="retryTarget">다시 시도</button>
		</div>

		<div v-if="initialLoading" class="comments__initial-skeleton" aria-hidden="true">
			<div class="comments__form-skeleton">
				<span class="ui-skeleton ui-skeleton--circle"></span>
				<span class="ui-skeleton"></span>
			</div>
			<div v-for="index in 2" :key="index" class="comments__row-skeleton">
				<span class="ui-skeleton ui-skeleton--circle"></span>
				<div>
					<span class="ui-skeleton"></span>
					<span class="ui-skeleton"></span>
					<span class="ui-skeleton"></span>
				</div>
			</div>
		</div>

		<!-- 로그인하지 않았으면 쓰는 칸 대신 로그인으로 보낸다.
				 빈 칸을 보여 주고 누른 뒤에 막으면 쓴 글이 날아간다 -->
		<div v-else-if="!isSignedIn" ref="signinBox" class="comment-signin">
			<p class="comment-signin__text">댓글을 남기려면 로그인이 필요합니다.</p>
			<button class="ui-button ui-button--accent" type="button" @click="goToLogin">
				로그인하고 댓글 쓰기
			</button>
		</div>

		<CommentComposer
			v-else
			ref="composer"
			v-model="draft"
			:member="member"
			:placeholder="commentPlaceholder"
			:max-length="commentMaxLength"
			:pending="submitting"
			:error="formError"
			@submit="changeComment(submitComment)"
			@signout="signOut"
		/>

		<p v-if="!initialLoading && reactionError" class="comment-reaction__error" role="alert">
			{{ reactionError }}
		</p>
		<p v-if="!initialLoading && deleteError" class="comment-reaction__error" role="alert">
			{{ deleteError }}
		</p>

		<ul v-if="!initialLoading" class="comment-list">
			<li
				v-for="comment in items"
				:id="`comment-${comment.id}`"
				:key="comment.id"
				tabindex="-1"
				class="comment"
			>
				<div class="comment__main">
					<span
						class="comment-avatar"
						:class="{ 'comment-avatar--deleted': comment.deleted }"
					>{{ comment.deleted ? '' : avatarInitial(comment.author) }}</span>

					<div v-if="comment.deleted" class="comment__content">
						<!--
							가린 주체에 따라 말이 달라야 한다. 운영자가 가린 것을 "삭제된 댓글" 이라고
							하면 글쓴이가 자기가 지운 줄 알고, 반대면 없는 일을 만든다
						-->
						<p class="comment__text comment__text--deleted">
							{{ comment.hiddenByAdmin ? '운영자가 가린 댓글입니다.' : '삭제된 댓글입니다.' }}
						</p>
					</div>

					<div v-else class="comment__content">
						<div class="comment__meta">
							<span class="comment__author">{{ comment.author }}</span>
							<span v-if="comment.isAuthor" class="comment__badge">작성자</span>
							<time class="comment__time" :datetime="comment.createdAtIso">{{ comment.createdAt }}</time>
							<!--
								말이 오간 뒤에 조용히 바뀌면 뒤에 달린 답글이 엉뚱한 말에 답한 것처럼
								보인다. 고쳤다는 사실만 남기고 무엇을 고쳤는지는 남기지 않는다
							-->
							<span v-if="comment.edited" class="comment__edited">수정됨</span>
						</div>
						<CommentEditForm
							v-if="editingId === comment.id"
							ref="editForm"
							v-model="editDraft"
							:max-length="commentMaxLength"
							:rows="3"
							label="댓글 고치기"
							:pending="editPending"
							:error="editError"
							@save="changeComment(saveEdit, comment)"
							@cancel="cancelEdit"
						/>

						<p v-else class="comment__text">{{ comment.content }}</p>

						<CommentActions
							:comment="comment"
							:signed-in="isSignedIn"
							:editing="editingId === comment.id"
							:deleting="deletingId === comment.id"
							:reaction-pending="isReactionPending(comment.id)"
							:delete-pending="deletePending"
							@react="changeComment(reactToComment, comment, $event)"
							@reply="toggleReply(comment.id)"
							@report="openReport(comment)"
							@edit="openEdit(comment)"
							@ask-delete="askDelete(comment)"
							@confirm-delete="changeComment(confirmDelete, comment)"
							@cancel-delete="cancelDelete"
						/>


					</div>
				</div>

				<div v-if="comment.replies.length || comment.replyHasNext || replyTargetId === comment.id" class="comment__replies">
					<div
						v-for="reply in comment.replies"
						:id="`comment-${reply.id}`"
						:key="reply.id"
						tabindex="-1"
						class="reply"
					>
						<span
							class="comment-avatar"
							:class="{ 'comment-avatar--author': reply.isAuthor }"
						>
							{{ avatarInitial(reply.author) }}
						</span>
						<div class="comment__content">
							<div class="comment__meta">
								<span class="comment__author">{{ reply.author }}</span>
								<span v-if="reply.isAuthor" class="comment__badge">작성자</span>
								<time class="comment__time" :datetime="reply.createdAtIso">{{ reply.createdAt }}</time>
								<span v-if="reply.edited" class="comment__edited">수정됨</span>
							</div>
							<CommentEditForm
								v-if="editingId === reply.id"
								ref="editForm"
								v-model="editDraft"
								:max-length="commentMaxLength"
								:rows="2"
								label="답글 고치기"
								:pending="editPending"
								:error="editError"
								@save="changeComment(saveEdit, reply)"
								@cancel="cancelEdit"
							/>

							<p v-else class="comment__text">{{ reply.content }}</p>
							<CommentActions
								reply
								:comment="reply"
								:signed-in="isSignedIn"
								:editing="editingId === reply.id"
								:deleting="deletingId === reply.id"
								:reaction-pending="isReactionPending(reply.id)"
								:delete-pending="deletePending"
								@react="changeComment(reactToComment, reply, $event)"
								@report="openReport(reply)"
								@edit="openEdit(reply)"
								@ask-delete="askDelete(reply)"
								@confirm-delete="changeComment(confirmDelete, reply, comment)"
								@cancel-delete="cancelDelete"
							/>
						</div>
					</div>

					<p v-if="replyErrors.get(comment.id)" class="comment-reaction__error" role="alert">{{ replyErrors.get(comment.id) }}</p>
					<!-- 받는 동안에도 누른 단추의 초점을 지키려고 disabled 대신 aria-disabled 를 쓴다.
							 그사이 다시 누른 것은 loadReplies 가 막는다 -->
					<button
						v-if="comment.replyHasNext"
						class="comment__more"
						type="button"
						:aria-disabled="replyLoadingIds.has(comment.id)"
						@click="loadReplies(comment)"
					>{{ replyLoadingIds.has(comment.id) ? '답글 불러오는 중…' : replyErrors.has(comment.id) ? '답글 다시 시도' : '답글 더 보기' }}</button>
					<!-- 로그인하지 않았으면 답글 칸 대신 로그인으로 보낸다. 맨 위 댓글 칸과 같은 이유다.
							 커서는 입력칸이 놓일 자리의 로그인 단추로 옮긴다 — 그래서 같은 ref 를 쓴다 -->
					<div
						v-if="replyTargetId === comment.id && !isSignedIn"
						class="comment-signin comment-signin--reply"
					>
						<p class="comment-signin__text">답글을 달려면 로그인이 필요합니다.</p>
						<div class="comment-form__actions">
							<button class="ui-button" type="button" @click="toggleReply(comment.id)">
								취소
							</button>
							<button
								ref="replyInput"
								class="ui-button ui-button--accent"
								type="button"
								@click="goToLoginToReply(comment.id)"
							>
								로그인하고 답글 쓰기
							</button>
						</div>
					</div>
					<form
						v-else-if="replyTargetId === comment.id"
						class="reply-form"
						@submit.prevent="submitReplyForm(comment.id)"
					>
						<p class="reply-form__target">{{ comment.author }} 님에게 답글 쓰는 중</p>
						<textarea
							ref="replyInput"
							v-model="replyDraft"
							class="reply-form__input"
							:maxlength="commentMaxLength"
							rows="2"
						></textarea>
						<div class="reply-form__footer">
							<span class="comment-form__counter">
								{{ replyDraft.length }} / {{ commentMaxLength }}
							</span>
							<div class="comment-form__actions">
								<button class="ui-button" type="button" @click="toggleReply(comment.id)">
									취소
								</button>
								<button
									class="ui-button ui-button--accent"
									type="submit"
									:aria-disabled="replySubmitting"
								>
									{{ replySubmitting ? '등록 중' : '답글 등록' }}
								</button>
							</div>
						</div>
						<p v-if="replyError" class="comment-form__error" role="alert">{{ replyError }}</p>
					</form>
				</div>
			</li>
		</ul>

		<!-- 스크롤이 닿으면 자동으로 불러오고, 버튼은 키보드 사용자를 위한 대체 수단 -->
		<div v-if="!initialLoading && !loadError" ref="sentinel" class="comments__sentinel">
			<p v-if="loadMoreError" class="comment-reaction__error" role="alert">{{ loadMoreError }}</p>
			<div v-if="loading" class="comments__more-skeleton" aria-hidden="true">
				<span class="ui-skeleton ui-skeleton--circle"></span>
				<span class="ui-skeleton"></span>
			</div>
			<button v-else-if="hasNext" class="comments__more" type="button" @click="loadMore">
				{{ loadMoreError ? '댓글 다시 시도' : '댓글 더 보기' }}
			</button>
			<span v-else>{{ items.length === 0 ? '아직 댓글이 없습니다' : '마지막 댓글입니다' }}</span>
		</div>

		<div v-if="showBottomAd" class="post-ad">
			<span class="post-ad__label">광고 · AD</span>
			<div class="post-ad__slot">{{ comments.bottomAd.label }}</div>
		</div>

		<!-- 접수 결과. 창은 닫히므로 남는 자리가 있어야 무엇이 됐는지 알 수 있다 -->
		<p v-if="reportDone" class="comments__report-done" role="status">{{ reportDone }}</p>

		<CommentReportDialog
			:open="reportTarget !== null"
			:target="reportTarget?.author ?? ''"
			:pending="reportPending"
			:error="reportError"
			@submit="submitReport"
			@close="closeReport"
		/>
	</section>
</template>

<style scoped>
/* 답글 등록 단추는 초점을 지키려고 aria-disabled 를 쓰지만 보이는 모습은 disabled 와 같게 둔다 */
.reply-form .ui-button[aria-disabled='true'] {
	cursor: wait;
	opacity: 0.55;
}

.reply-form .ui-button--accent[aria-disabled='true']:hover {
	border-color: var(--accent-strong);
	background: var(--accent-strong);
}

/* 목록을 다시 받은 뒤 초점을 이어받는 제목. 공개 홈 영역 제목과 같은 테두리로 자리를 보인다 */
.comments__title:focus-visible {
	outline: 2px solid var(--accent);
	outline-offset: 4px;
}
</style>
