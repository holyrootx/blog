<script setup>
/**
 * 닉네임을 정하는 칸. 신규 가입과 "새로 만들기" 가 같이 쓴다.
 *
 * 두 경우의 차이는 문구와 처음 채워 둘 값뿐이라 화면을 따로 만들지 않는다.
 */
const props = defineProps({
	title: { type: String, required: true },
	description: { type: String, default: '' },
	submitLabel: { type: String, default: '시작하기' },
	cancellable: { type: Boolean, default: false },
	submitting: { type: Boolean, default: false },
	disabled: { type: Boolean, default: false },
	errorMessage: { type: String, default: '' },
});

const emit = defineEmits(['submit', 'cancel']);

const MAX_LENGTH = 50;

// 화면을 오가도 작성한 닉네임을 잃지 않도록 부모가 입력값을 보관한다.
const nickname = defineModel({ type: String, default: '' });

function submit() {
	const trimmed = nickname.value.trim();

	// 서버도 막지만 여기서 먼저 걸러 준다. 빈 값으로 눌러 놓고 오류를 보는 것보다
	// 단추가 눌리지 않는 편이 무슨 일이 필요한지 분명하다
	if (trimmed === '' || props.submitting || props.disabled) {
		return;
	}

	emit('submit', trimmed);
}
</script>

<template>
	<form class="member-auth__panel" @submit.prevent="submit">
		<h1 class="member-auth__title">{{ title }}</h1>
		<p v-if="description" class="member-auth__description">{{ description }}</p>

		<label class="member-auth__label" for="member-nickname">닉네임</label>
		<input
			id="member-nickname"
			v-model="nickname"
			class="member-auth__input"
			type="text"
			autocomplete="nickname"
			:maxlength="MAX_LENGTH"
			placeholder="닉네임을 입력해 주세요"
		/>
		<p class="member-auth__counter">{{ nickname.trim().length }} / {{ MAX_LENGTH }}</p>

		<p v-if="errorMessage" class="member-auth__error" role="alert">{{ errorMessage }}</p>

		<div class="member-auth__actions">
			<button
				v-if="cancellable"
				class="ui-button"
				type="button"
				:disabled="submitting"
				@click="emit('cancel')"
			>뒤로</button>

			<!-- 보내는 동안에도 누른 단추가 초점을 지키도록 보내는 중은 aria-disabled 로 둔다.
					 다시 누른 것은 submit 의 props.submitting 가드가 막는다. 빈 값과 disabled 는 native 그대로 -->
			<button
				class="ui-button ui-button--accent"
				type="submit"
				:disabled="disabled || nickname.trim() === ''"
				:aria-disabled="submitting"
			>{{ submitting ? '처리 중…' : submitLabel }}</button>
		</div>
	</form>
</template>

<style scoped>
/* 보내는 중 모습은 .ui-button:disabled(_button.scss)와 같게 둔다.
	 accent 단추의 hover 색(:hover:not(:disabled))은 native disabled 일 때처럼 걸리지 않게 되돌린다 */
.ui-button--accent[aria-disabled='true'] {
	cursor: wait;
	opacity: 0.55;
}

.ui-button--accent[aria-disabled='true']:hover {
	border-color: var(--accent);
	background: var(--accent-strong);
}
</style>
