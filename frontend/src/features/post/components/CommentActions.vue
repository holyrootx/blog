<script setup>
import { computed, nextTick, ref, watch } from 'vue';
import CommentActionIcon from './CommentActionIcon.vue';

const props = defineProps({
	comment: { type: Object, required: true },
	signedIn: Boolean,
	reply: Boolean,
	editing: Boolean,
	deleting: Boolean,
	reactionPending: Boolean,
	deletePending: Boolean,
	// 방명록처럼 좋아요·답글 단추가 없는 자리에서 끈다
	reactions: { type: Boolean, default: true },
	replyable: { type: Boolean, default: true },
	// 신고 단추가 읽어 주는 이름. 비우면 답글/댓글로 고른다
	subject: { type: String, default: '' },
});
const emit = defineEmits(['react', 'reply', 'report', 'edit', 'ask-delete', 'confirm-delete', 'cancel-delete']);
const subjectName = computed(() => props.subject || (props.reply ? '답글' : '댓글'));
const canReport = computed(() => props.signedIn && !props.comment.deleted && !props.comment.mine);
const canManage = computed(() => props.signedIn && !props.comment.deleted && props.comment.mine);
const reported = computed(() => Boolean(props.comment.reportedByMe));
const deleteButton = ref(null);
const cancelButton = ref(null);

// 반응·지우기 단추는 보내는 동안에도 초점을 지키려고 disabled 대신 aria-disabled 를 쓴다.
// 그사이 다시 누른 것은 여기서 막아, 부모가 함께 보내는 새로고침 취소 같은 일도 다시 일어나지 않게 한다
function react(type) {
	if (!props.reactionPending) {
		emit('react', type);
	}
}

function confirmDelete() {
	if (!props.deletePending) {
		emit('confirm-delete');
	}
}

// 지우는 중에 확인 줄이 닫히면(실패) 누르던 '지우기'가 사라져 초점이 문서로 떨어진다.
// 그때만 다시 나타난 '삭제'로 돌려준다. 사용자가 옮긴 초점은 건드리지 않고, '취소'로 닫는 경우는 cancelDelete 가 맡는다
watch([() => props.deleting, () => props.deletePending], ([deleting], [wasDeleting, wasPending]) => {
	if (deleting || !wasDeleting || !wasPending) {
		return;
	}
	const active = document.activeElement;
	if ((active === null || active === document.body) && deleteButton.value) {
		deleteButton.value.focus();
	}
}, { flush: 'post' });

function isFocusLost() {
	const active = document.activeElement;
	return active === null || active === document.body;
}

// '삭제'로 확인 줄을 열거나 '취소'로 닫으면 누른 단추가 사라져 초점이 문서로 떨어진다.
// 누른 단추에 초점이 있었고 바뀐 뒤에도 초점을 잃은 채일 때만 새로 나타난 단추로 옮긴다.
// 열 때는 '지우기'가 아닌 '취소'로 보내, Enter 를 한 번 더 눌러도 지워지지 않게 한다
async function askDelete(event) {
	const hadFocus = document.activeElement === event.currentTarget;
	emit('ask-delete');
	await nextTick();
	if (hadFocus && props.deleting && isFocusLost()) {
		cancelButton.value?.focus();
	}
}

async function cancelDelete(event) {
	const hadFocus = document.activeElement === event.currentTarget;
	emit('cancel-delete');
	await nextTick();
	if (hadFocus && !props.deleting && isFocusLost()) {
		deleteButton.value?.focus();
	}
}
</script>

<template>
	<div class="comment__actions">
		<template v-if="reactions">
			<button
				class="comment__action comment__action--icon"
				:class="{ 'comment__action--active': comment.likedByMe }"
				type="button"
				:aria-disabled="reactionPending"
				:aria-pressed="comment.likedByMe"
				aria-label="좋아요"
				title="좋아요"
				@click="react('LIKE')"
			>
				<CommentActionIcon name="like" />
				{{ comment.likeCount }}
			</button>
			<button
				class="comment__action comment__action--icon"
				:class="{ 'comment__action--active': comment.dislikedByMe }"
				type="button"
				:aria-disabled="reactionPending"
				:aria-pressed="comment.dislikedByMe"
				aria-label="싫어요"
				title="싫어요"
				@click="react('DISLIKE')"
			>
				<CommentActionIcon name="dislike" />
				{{ comment.dislikeCount }}
			</button>
		</template>
		<button
			v-if="!reply && replyable"
			class="comment__action comment__action--strong"
			type="button"
			@click="emit('reply')"
		>
			답글
		</button>
		<button
			v-if="canReport"
			class="comment__action comment__action--icon comment__action--report"
			:class="{ 'comment__action--reported': reported }"
			type="button"
			:disabled="reported"
			:aria-label="reported ? `이미 신고한 ${subjectName}` : '신고'"
			:title="reported ? `이미 신고한 ${subjectName}입니다` : '신고'"
			@click="emit('report')"
		>
			<CommentActionIcon name="report" />
			{{ reported ? '신고됨' : '신고' }}
		</button>

		<template v-if="canManage">
			<button
				v-if="!editing"
				class="comment__action"
				type="button"
				@click="emit('edit')"
			>수정</button>

			<!-- 지우기는 되돌릴 수 없다. 좋아요 옆에 붙어 있어서 한 번 더 묻는다 -->
			<template v-if="deleting">
				<span class="comment__confirm">정말 지울까요?</span>
				<button
					class="comment__action comment__action--danger"
					type="button"
					:aria-disabled="deletePending"
					@click="confirmDelete"
				>{{ deletePending ? '지우는 중…' : '지우기' }}</button>
				<button ref="cancelButton" class="comment__action" type="button" @click="cancelDelete">취소</button>
			</template>
			<button v-else ref="deleteButton" class="comment__action" type="button" @click="askDelete">
				삭제
			</button>
		</template>
	</div>
</template>

<style scoped>
/* aria-disabled 단추도 disabled 일 때와 같은 굵기로 보인다(_post.scss 의 .comment__action:disabled) */
.comment__action[aria-disabled='true'] {
	font-weight: 600;
}
</style>
