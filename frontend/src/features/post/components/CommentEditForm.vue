<script setup>
import { ref } from 'vue';

const props = defineProps({
	modelValue: { type: String, default: '' },
	maxLength: { type: Number, default: 1000 },
	rows: { type: Number, default: 3 },
	label: { type: String, default: '댓글 고치기' },
	pending: Boolean,
	error: { type: String, default: '' },
});
const emit = defineEmits(['update:modelValue', 'save', 'cancel']);
const input = ref(null);
// 폼을 연 쪽이 초점을 정한다. 처음 그려질 때 스스로 초점을 가져가지 않는다
defineExpose({ focus: (options) => input.value?.focus(options) });

// 저장 단추는 보내는 동안에도 초점을 지키려고 aria-disabled 를 쓴다. 그사이 다시 누른 것은 여기서 막는다
function save() {
	if (!props.pending) {
		emit('save');
	}
}
</script>

<template>
	<form class="comment-edit" @submit.prevent="save">
		<textarea
			ref="input"
			:value="modelValue"
			class="comment-edit__input"
			:rows="rows"
			:maxlength="maxLength"
			:aria-label="label"
			@input="emit('update:modelValue', $event.target.value)"
		></textarea>
		<p v-if="error" class="comment-edit__error" role="alert">{{ error }}</p>
		<div class="comment-edit__actions">
			<!-- 방명록의 비밀글 고르기처럼 고칠 때만 쓰는 선택지 자리 -->
			<slot name="options" />
			<button class="comment__action" type="button" @click="emit('cancel')">취소</button>
			<button
				class="comment__action comment__action--strong"
				type="submit"
				:disabled="modelValue.trim() === ''"
				:aria-disabled="pending"
			>{{ pending ? '저장 중…' : '저장' }}</button>
		</div>
	</form>
</template>
