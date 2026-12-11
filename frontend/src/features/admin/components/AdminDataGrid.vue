<script setup>
import { computed, nextTick, ref, watch } from 'vue';

// 표. columns 로 열을 정의하고, 특별한 셀은 #cell-{key} 슬롯으로 갈아끼운다.
const props = defineProps({
	// [{ key, label, width?, align? }]
	columns: {
		type: Array,
		required: true,
	},
	rows: {
		type: Array,
		default: () => [],
	},
	rowKey: {
		type: String,
		default: 'id',
	},
	loading: {
		type: Boolean,
		default: false,
	},
	emptyText: {
		type: String,
		default: '조회된 데이터가 없습니다.',
	},
	errorText: {
		type: String,
		default: '',
	},
	// 실패 문구만 보조기기에 바로 알릴 표에서 'alert' 를 준다. 다시 시도 버튼은 알림 밖에 둔다.
	// 기본값을 비워 두는 이유: 이미 다른 알림 영역이 있는 화면에서 같은 실패를 두 번 알리지 않게 한다
	errorRole: {
		type: String,
		default: null,
		validator: (value) => value === 'alert',
	},
	// 행을 누르면 상세 팝업이 열리는 표인지.
	// true 일 때만 커서가 pointer 로 바뀌고 row-click 이 발생한다.
	rowClickable: {
		type: Boolean,
		default: false,
	},
	// 일괄 삭제처럼 여러 행을 골라야 하는 표인지.
	// true 면 첫 열에 체크박스가 붙는다.
	selectable: {
		type: Boolean,
		default: false,
	},
	// 선택된 행의 rowKey 값 배열. v-model:selected-keys 로 쓴다
	selectedKeys: {
		type: Array,
		default: () => [],
	},
	// 왼쪽 목록에서 고른 항목을 오른쪽에 보여 주는 화면처럼, 지금 보고 있는 행의 rowKey 값
	activeKey: {
		type: [String, Number],
		default: null,
	},
	// 이보다 좁아지면 표 안에서 가로로 넘긴다. 비우면 기본값(전체 폭 목록 기준).
	// 화면을 둘로 나눠 쓰는 좁은 표는 칸이 적어서 더 작게 준다
	minWidth: {
		type: String,
		default: null,
	},
});

const emit = defineEmits(['row-click', 'update:selectedKeys', 'retry']);

const state = computed(() => {
	if (props.loading) {
		return 'loading';
	}
	if (props.errorText) {
		return 'error';
	}
	if (props.rows.length === 0) {
		return 'empty';
	}
	return 'rows';
});

// '다시 시도'를 누르면 오류 행이 뼈대 행으로 바뀌면서 누른 버튼이 사라지고 초점이 body 로 떨어진다.
// 그대로 두면 다시 실패했을 때 같은 버튼까지 처음부터 다시 옮겨 가야 한다.
// 표 자신의 전환으로 초점을 잃은 경우에만 기다리는 동안 표가 초점을 맡고, 다시 실패하면 새 버튼으로 돌려준다.
// 그사이 사용자가 옮긴 초점이나 닫혀서 사라진 표에는 손대지 않는다.
const tableRef = ref(null);
const retryButtonRef = ref(null);
const isTableHoldingFocus = ref(false);
let isRetryFocusPending = false;

function isFocusLost() {
	return document.activeElement === null || document.activeElement === document.body;
}

async function retry(event) {
	isRetryFocusPending = document.activeElement === event.currentTarget;
	emit('retry');
	await nextTick();
	// 재시도가 조회로 이어지지 않았다면 나중의 다른 조회에서 초점을 옮기지 않는다
	if (state.value !== 'loading') {
		isRetryFocusPending = false;
	}
}

function releaseTableFocus() {
	isTableHoldingFocus.value = false;
}

watch(state, async (next) => {
	if (!isRetryFocusPending) {
		return;
	}
	if (next === 'loading') {
		if (!isFocusLost()) {
			isRetryFocusPending = false;
			return;
		}
		isTableHoldingFocus.value = true;
		await nextTick();
		if (isFocusLost()) {
			tableRef.value?.focus({ preventScroll: true });
		}
		// 그사이 사용자가 초점을 옮겼거나 표가 사라졌으면 임시 초점 자리를 남기지 않는다
		if (!tableRef.value || document.activeElement !== tableRef.value) {
			isTableHoldingFocus.value = false;
			isRetryFocusPending = false;
		}
		return;
	}
	isRetryFocusPending = false;
	if (next === 'error' && tableRef.value && document.activeElement === tableRef.value) {
		retryButtonRef.value?.focus({ preventScroll: true });
	}
}, { flush: 'post' });

const messageColspan = computed(() => props.columns.length + (props.selectable ? 1 : 0));

const pageKeys = computed(() => props.rows.map((row) => row[props.rowKey]));

// 헤더 체크박스는 "현재 페이지 전체"를 대상으로 한다
const allChecked = computed(
	() => pageKeys.value.length > 0
		&& pageKeys.value.every((key) => props.selectedKeys.includes(key)),
);

const someChecked = computed(
	() => !allChecked.value
		&& pageKeys.value.some((key) => props.selectedKeys.includes(key)),
);

function isChecked(row) {
	return props.selectedKeys.includes(row[props.rowKey]);
}

function isActive(row) {
	return props.activeKey !== null && row[props.rowKey] === props.activeKey;
}

function toggleRow(row) {
	const key = row[props.rowKey];
	const next = isChecked(row)
		? props.selectedKeys.filter((selected) => selected !== key)
		: [...props.selectedKeys, key];

	emit('update:selectedKeys', next);
}

function toggleAll() {
	if (allChecked.value) {
		// 현재 페이지만 해제하고 다른 페이지 선택은 남긴다
		emit('update:selectedKeys', props.selectedKeys.filter((key) => !pageKeys.value.includes(key)));
		return;
	}

	const merged = new Set([...props.selectedKeys, ...pageKeys.value]);
	emit('update:selectedKeys', [...merged]);
}

function onRowClick(row) {
	if (!props.rowClickable) {
		return;
	}

	emit('row-click', row);
}
</script>

<template>
	<div class="admin-grid">
		<table
			ref="tableRef"
			class="admin-grid__table"
			:class="{ 'admin-grid__table--clickable': rowClickable }"
			:style="minWidth ? { minWidth } : undefined"
			:tabindex="isTableHoldingFocus ? -1 : undefined"
			@blur="releaseTableFocus"
		>
			<colgroup>
				<col v-if="selectable" style="width: 46px" />
				<col v-for="column in columns" :key="column.key" :style="{ width: column.width }" />
			</colgroup>

			<thead>
				<tr>
					<th v-if="selectable" class="admin-grid__check-cell">
						<input
							type="checkbox"
							:checked="allChecked"
							:indeterminate.prop="someChecked"
							:disabled="rows.length === 0"
							aria-label="이 페이지 전체 선택"
							@change="toggleAll"
						/>
					</th>
					<th
						v-for="column in columns"
						:key="column.key"
						:style="{ textAlign: column.align ?? 'left' }"
					>
						{{ column.label }}
					</th>
				</tr>
			</thead>

			<tbody>
				<!-- 로딩: 문구 대신 뼈대.
						 td 를 직접 flex 로 만들면 셀 너비가 무너지므로 안쪽 div 에서 정렬한다 -->
				<tr v-if="state === 'loading'">
					<td :colspan="messageColspan">
						<div class="admin-grid__skeleton">
							<span></span><span></span><span></span>
						</div>
					</td>
				</tr>

				<tr v-else-if="state === 'error'">
					<td :colspan="messageColspan">
						<div class="admin-grid__error">
							<span class="admin-grid__error-icon" aria-hidden="true">!</span>
							<span :role="errorRole">{{ errorText }}</span>
							<button ref="retryButtonRef" class="admin-grid__retry" type="button" @click="retry">
								다시 시도
							</button>
						</div>
					</td>
				</tr>

				<tr v-else-if="state === 'empty'">
					<td class="admin-grid__message" :colspan="messageColspan">{{ emptyText }}</td>
				</tr>

				<template v-else>
					<tr
						v-for="row in rows"
						:key="row[rowKey]"
						:class="{
							'admin-grid__row--checked': selectable && isChecked(row),
							'admin-grid__row--active': isActive(row),
						}"
						:aria-current="isActive(row) ? 'true' : undefined"
						@click="onRowClick(row)"
					>
						<!-- 체크박스를 눌렀을 때 행 클릭(팝업)이 같이 일어나지 않게 막는다 -->
						<td v-if="selectable" class="admin-grid__check-cell" @click.stop>
							<input
								type="checkbox"
								:checked="isChecked(row)"
								:aria-label="`${row[rowKey]}번 선택`"
								@change="toggleRow(row)"
							/>
						</td>
						<td
							v-for="column in columns"
							:key="column.key"
							:style="{ textAlign: column.align ?? 'left' }"
						>
							<slot :name="`cell-${column.key}`" :row="row" :value="row[column.key]">
								{{ row[column.key] ?? '-' }}
							</slot>
						</td>
					</tr>
				</template>
			</tbody>
		</table>
	</div>
</template>
