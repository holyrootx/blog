import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { createPostComment } from '../api/postApi';
import { notifyError } from '../../../shared/toast/toastStore';
import { getAuthenticationGeneration } from '../../../shared/api/blogApiClient';

export function useCommentComposer({ postId, items, total, member, replyInput }) {
	const submitting = ref(false);
	const replySubmitting = ref(false);
	const draft = ref('');
	const replyTargetId = ref(null);
	const replyDraft = ref('');
	const formError = ref('');
	const replyError = ref('');

	let revision = 0;
	let replyRevision = 0;
	// 계정이 바뀌면 이전 요청의 성공·실패가 새 목록과 초안에 적용되면 안 된다.
	watch([postId, () => member.value?.id ?? null], ([nextPostId], [previousPostId, previousMemberId]) => {
		revision += 1;
		replyRevision += 1;
		submitting.value = false;
		replySubmitting.value = false;
		draft.value = '';
		replyDraft.value = '';
		// 비회원이 로그인 안내에서 고른 답글 대상은 로그인 성공 뒤에도 유지한다.
		if (nextPostId !== previousPostId || previousMemberId !== null) {
			replyTargetId.value = null;
		}
		formError.value = '';
		replyError.value = '';
	}, { flush: 'sync' });
	onBeforeUnmount(() => { revision += 1; });

	function canReplyTo(parentId) {
		return items.value.some(comment => comment.id === parentId && !comment.deleted);
	}

	function currentReplyInput() {
		// v-for 안의 ref는 배열이지만 열린 답글 폼은 하나다.
		return Array.isArray(replyInput.value) ? replyInput.value[0] : replyInput.value;
	}

	watch(items, async () => {
		const parentId = replyTargetId.value;
		if (parentId === null) {
			return;
		}
		if (!canReplyTo(parentId)) {
			toggleReply(parentId);
			return;
		}

		// 같은 행이라도 목록 순서가 바뀌어 DOM에서 이동하면 입력 중이던 초점을 잃을 수 있다.
		const input = currentReplyInput();
		if (input && input === document.activeElement) {
			const previousRevision = replyRevision;
			await nextTick();
			if (previousRevision === replyRevision && input.isConnected && document.activeElement === document.body) {
				input.focus({ preventScroll: true });
			}
		}
	});

	function toggleReply(commentId) {
		replyRevision += 1;
		replyTargetId.value = replyTargetId.value === commentId ? null : commentId;
		replyDraft.value = '';
		replyError.value = '';

		if (replyTargetId.value === null) {
			return;
		}

		// 답글 칸은 지금 막 만들어져서 아직 화면에 없다. 그려진 뒤에 커서를 옮긴다.
		nextTick(() => currentReplyInput()?.focus());
	}

	async function submitComment() {
		const content = draft.value.trim();

		if (!content || submitting.value) {
			formError.value = content ? '' : '댓글 내용을 입력해 주세요.';
			return;
		}

		const requestedRevision = revision;
		const requestedPostId = postId.value;
		const requestedAuthentication = getAuthenticationGeneration();
		const author = { nickname: member.value?.nickname, role: member.value?.role };
		submitting.value = true;
		formError.value = '';

		try {
			const created = await createPostComment(requestedPostId, { content });
			if (requestedRevision !== revision || requestedAuthentication !== getAuthenticationGeneration()) {
				return;
			}
			if (!containsComment(created?.id)) {
				items.value = [toCreatedComment(created?.id, content, author), ...items.value];
				total.value += 1;
			}
			if (draft.value.trim() === content) {
				draft.value = '';
			}
		} catch (error) {
			if (requestedRevision !== revision || requestedAuthentication !== getAuthenticationGeneration()) {
				return;
			}
			formError.value = error?.message ?? '댓글을 등록하지 못했습니다.';
			notifyError(formError.value);
		} finally {
			if (requestedRevision === revision) {
				submitting.value = false;
			}
		}
	}

	async function submitReply(parentId) {
		if (parentId !== replyTargetId.value || !canReplyTo(parentId)) {
			return;
		}
		const content = replyDraft.value.trim();

		if (!content || replySubmitting.value) {
			replyError.value = content ? '' : '답글 내용을 입력해 주세요.';
			return;
		}

		const requestedRevision = revision;
		const requestedReplyRevision = replyRevision;
		const requestedPostId = postId.value;
		const requestedAuthentication = getAuthenticationGeneration();
		const author = { nickname: member.value?.nickname, role: member.value?.role };
		replySubmitting.value = true;
		replyError.value = '';

		try {
			const created = await createPostComment(requestedPostId, { content, parentId });
			if (requestedRevision !== revision || requestedAuthentication !== getAuthenticationGeneration()) {
				return;
			}
			const parent = items.value.find((comment) => comment.id === parentId);

			if (!containsComment(created?.id)) {
				if (parent) {
					parent.replies = [...parent.replies, toCreatedComment(created?.id, content, author)];
				}
				total.value += 1;
			}
			if (requestedReplyRevision === replyRevision && replyDraft.value.trim() === content) {
				replyDraft.value = '';
				replyTargetId.value = null;
			}
		} catch (error) {
			if (requestedRevision !== revision || requestedReplyRevision !== replyRevision
					|| requestedAuthentication !== getAuthenticationGeneration()) {
				return;
			}
			replyError.value = error?.message ?? '답글을 등록하지 못했습니다.';
			notifyError(replyError.value);
		} finally {
			if (requestedRevision === revision) {
				replySubmitting.value = false;
			}
		}
	}

	function containsComment(id) {
		// 응답을 기다리는 동안 목록/답글 조회에 먼저 포함된 행은 다시 세지 않는다.
		return items.value.some(comment => comment.id === id || comment.replies.some(reply => reply.id === id));
	}

	function toCreatedComment(id, content, author) {
		return {
			id,
			author: author.nickname ?? '',
			createdAt: '방금 전',
			content,
			isAuthor: author.role === 'ROLE_ADMIN',
			deleted: false,
			likeCount: 0,
			dislikeCount: 0,
			likedByMe: false,
			dislikedByMe: false,
			// 방금 내가 쓴 것이다. 안 넣으면 새로고침 전까지 내 댓글에 신고 단추가 보인다
			mine: true,
			hiddenReplyCount: 0,
			replies: [],
		};
	}

	return {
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
	};
}
