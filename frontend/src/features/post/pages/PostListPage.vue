<script setup>
import { computed, nextTick, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';

import HighlightedText from '../../search/components/HighlightedText.vue';
import ViewedPostBadge from '../../member/components/ViewedPostBadge.vue';
import { getPosts } from '../api/postApi';
import { loadCategories } from '../data/categoryStore';
import { readPostListQuery, toPostListQuery } from '../data/postListQuery';
import { getHomePosts } from '../../home/api/homeApi';
import { useSectionLoader } from '../../../shared/composables/useSectionLoader';

/**
 * 전체 글 목록.
 *
 * <p>대문의 "전체 보기" 와 상단 카테고리가 오는 자리다. 그전까지는 이 화면이 없어서
 * 두 링크가 모두 빈 화면으로 떨어졌다.</p>
 *
 * <p>조회조건을 주소에 둔다. 뒤로 가기로 보던 페이지로 돌아오고, 링크를 그대로 보낼 수 있다.
 * 화면 안 상태로 들고 있으면 둘 다 안 된다.</p>
 */
const route = useRoute();
const router = useRouter();

const PAGE_SIZE = 12;
const FALLBACK_POST_SIZE = 4;

const categories = ref([]);
const posts = ref([]);
const fallbackPosts = ref([]);
const totalElements = ref(0);
const totalPages = ref(0);
const lastAvailablePage = ref(null);
const categoriesLoading = ref(true);
const failed = ref(false);
const refreshFailed = ref(false);
const retryAttempt = ref(null);
const retryButton = ref(null);
const titleElement = ref(null);
const resultGrid = ref(null);
let pendingPageFocus = null;
let hasRequestedFallback = false;

const sections = useSectionLoader(['posts', 'fallback']);
const loading = computed(() => sections.loading.posts && !(retryAttempt.value && refreshFailed.value));
const fallbackLoading = computed(() => sections.loading.fallback);

const listCondition = computed(() => readPostListQuery(route.query));
const page = computed(() => listCondition.value.page);
const categoryId = computed(() => listCondition.value.categoryId);
const sort = computed(() => listCondition.value.sort);
const keyword = computed(() => listCondition.value.keyword);

const currentCategoryName = computed(
	() => categories.value.find((category) => category.id === categoryId.value)?.name ?? '',
);

const heading = computed(() => {
	if (keyword.value) {
		return `‘${keyword.value}’ 검색 결과`;
	}

	return currentCategoryName.value || '전체 글';
});

/**
 * 번호를 열 개씩 묶어 보여 준다.
 *
 * <p>전에는 현재 쪽 앞뒤로 두 칸씩만 그렸다. 줄이 넘치지는 않았지만 누를 때마다 번호가
 * 한 칸씩 밀려서, 아까 본 쪽을 다시 찾기 어려웠다. 묶음은 자리가 고정이라 8쪽이
 * 어디쯤인지 눈으로 익힌 자리가 그대로 남는다.</p>
 */
const BLOCK_SIZE = 10;

const blockStart = computed(() => Math.floor((page.value - 1) / BLOCK_SIZE) * BLOCK_SIZE + 1);
const blockEnd = computed(() => Math.min(blockStart.value + BLOCK_SIZE - 1, totalPages.value));

const hasPreviousBlock = computed(() => blockStart.value > 1);
const hasNextBlock = computed(() => blockEnd.value < totalPages.value);

const pageNumbers = computed(() => {
	const numbers = [];

	for (let number = blockStart.value; number <= blockEnd.value; number += 1) {
		numbers.push(number);
	}

	return numbers;
});

function queryFor(changes) {
	return toPostListQuery(readPostListQuery({
		...route.query,
		...changes,
	}));
}

/**
 * 조건이 같으면 전에 받은 목록을 먼저 보여 준다. 글을 열었다가 뒤로 왔을 때 스켈레톤부터
 * 다시 그리지 않는다. 화면은 언제나 새로 받아 바꾼다.
 */
async function load({ retry = false } = {}) {
	const condition = {
		page: page.value,
		size: PAGE_SIZE,
		categoryId: categoryId.value,
		sort: sort.value,
		keyword: keyword.value,
	};
	const cacheKey = `post-list:${JSON.stringify(condition)}`;
	const preserveVisibleList = retry && refreshFailed.value;
	let succeeded = true;

	if (!retry) {
		sections.restart();
		sections.cancel('fallback');
		failed.value = false;
		refreshFailed.value = false;
		retryAttempt.value = null;
		fallbackPosts.value = [];
		hasRequestedFallback = false;
		lastAvailablePage.value = null;
	}

	await sections.load('posts', {
		cacheKey,
		request: () => getPosts(condition),
		apply: (result) => {
			posts.value = result.items;
			totalElements.value = result.totalElements;
			totalPages.value = result.totalPages;
			const outOfRange = result.items.length === 0 && result.totalPages > 0 && condition.page > result.totalPages;
			lastAvailablePage.value = outOfRange ? result.totalPages : null;
			if (outOfRange || result.items.length > 0 || !condition.keyword) {
				sections.cancel('fallback');
				fallbackPosts.value = [];
			} else if (!hasRequestedFallback) {
				// 캐시와 새 검색 응답이 모두 비어 있어도 추천 요청은 한 번만 보낸다
				hasRequestedFallback = true;
				loadFallback(`${cacheKey}:fallback`);
			}
		},
		onError: (error, { showingCached }) => {
			succeeded = false;
			console.error(error);
			refreshFailed.value = showingCached || preserveVisibleList;
			failed.value = !refreshFailed.value;
			if (refreshFailed.value) {
				return;
			}
			posts.value = [];
			fallbackPosts.value = [];
			totalElements.value = 0;
			totalPages.value = 0;
		},
	});
	return succeeded;
}

async function retryList() {
	if (retryAttempt.value) {
		return;
	}

	const path = route.fullPath;
	const attempt = Symbol();
	retryAttempt.value = attempt;
	const succeeded = await load({ retry: true });
	if (retryAttempt.value !== attempt || route.fullPath !== path) {
		return;
	}
	if (!succeeded) {
		retryAttempt.value = null;
		return;
	}

	// 성공해서 단추가 사라질 때 그 단추에 있던 초점만 목록 제목으로 옮긴다
	const wasFocused = retryButton.value === document.activeElement;
	failed.value = false;
	refreshFailed.value = false;
	await nextTick();
	if (retryAttempt.value === attempt) {
		retryAttempt.value = null;
		if (wasFocused && route.fullPath === path && document.activeElement === document.body) {
			titleElement.value?.focus({ preventScroll: true });
		}
	}
}

/**
 * 찾는 글이 없을 때 최근 글을 같이 내준다.
 *
 * <p>"없습니다" 만 있는 화면은 막다른 길이다. 찾던 것이 없다는 사실은 알려야 하지만,
 * 거기서 나갈 길도 같이 줘야 뒤로가기 말고 할 일이 생긴다.</p>
 */
function loadFallback(cacheKey) {
	return sections.load('fallback', {
		cacheKey,
		request: () => getHomePosts('latest', FALLBACK_POST_SIZE),
		apply: (found) => {
			fallbackPosts.value = found;
		},
		onError: (error, { showingCached }) => {
			console.error(error);
			// 선택적인 추천 조회가 실패해도 이미 표시한 검색 결과와 추천 캐시는 유지한다
			if (!showingCached) {
				fallbackPosts.value = [];
			}
		},
	});
}

function clearKeyword() {
	router.push({ name: 'post-list', query: queryFor({ q: '', page: '' }) });
}

function rememberKeyboardPage(event) {
	const link = event.target.closest('a[href]');
	pendingPageFocus = event.detail === 0 && link && link === document.activeElement && link.href !== window.location.href
		? { link, href: link.getAttribute('href') } : null;
}

function leavePageLink(event) {
	if (event.target === pendingPageFocus?.link && event.relatedTarget) {
		pendingPageFocus = null;
	}
}

// 주소가 바뀌면 다시 불러온다. 페이지·카테고리·정렬이 전부 주소에 있어서 이 하나로 끝난다
watch(() => route.fullPath, () => load(), { immediate: true });

// 새 결과가 그려졌을 때만 이동한다. 응답 전에 다른 곳으로 간 사용자의 초점은 그대로 둔다.
watch([() => route.fullPath, loading], ([path, busy]) => {
	if (!pendingPageFocus) {
		return;
	}
	const { link, href } = pendingPageFocus;
	if (router.resolve(path).href !== href) {
		pendingPageFocus = null;
		return;
	}
	if (!busy) {
		pendingPageFocus = null;
		const focused = document.activeElement;
		if (focused === link || (!link.isConnected && focused === document.body)) {
			resultGrid.value?.focus();
		}
	}
}, { flush: 'post' });

// 헤더도 같은 값을 쓴다. 같이 쓰는 자리를 거치므로 한 화면에 요청이 한 번만 나간다
loadCategories().then((found) => {
	categories.value = found;
}).finally(() => {
	categoriesLoading.value = false;
});

</script>

<template>
	<main class="public-shell__main post-list" :aria-busy="loading || categoriesLoading">
		<header class="post-list__head">
			<h1 ref="titleElement" class="post-list__title" tabindex="-1">{{ heading }}</h1>
			<span v-if="loading" class="ui-skeleton post-list__count-skeleton" aria-hidden="true"></span>
			<p v-else class="post-list__count">{{ totalElements }}편</p>
			<button
				v-if="keyword"
				class="post-list__clear"
				type="button"
				@click="clearKeyword"
			>검색 지우기</button>
		</header>

		<nav class="post-list__filters" aria-label="분류">
			<RouterLink
				class="post-list__filter"
				:class="{ 'post-list__filter--active': categoryId === null }"
				:to="{ name: 'post-list', query: queryFor({ category: '', page: '' }) }"
			>전체</RouterLink>
			<template v-if="categoriesLoading">
				<span
					v-for="index in 3"
					:key="`category-skeleton-${index}`"
					class="ui-skeleton post-list__filter-skeleton"
					aria-hidden="true"
				></span>
			</template>
			<RouterLink
				v-for="category in categories"
				:key="category.id"
				class="post-list__filter"
				:class="{ 'post-list__filter--active': categoryId === category.id }"
				:to="{ name: 'post-list', query: queryFor({ category: String(category.id), page: '' }) }"
			>{{ category.name }}</RouterLink>

			<span class="post-list__filter-gap"></span>

			<RouterLink
				class="post-list__filter"
				:class="{ 'post-list__filter--active': sort === 'latest' }"
				:to="{ name: 'post-list', query: queryFor({ sort: 'latest', page: '' }) }"
			>최신순</RouterLink>
			<RouterLink
				class="post-list__filter"
				:class="{ 'post-list__filter--active': sort === 'popular' }"
				:to="{ name: 'post-list', query: queryFor({ sort: 'popular', page: '' }) }"
			>인기순</RouterLink>
		</nav>

		<div v-if="failed || refreshFailed" :class="failed ? 'post-list__empty' : 'post-list__head'">
			<p v-if="failed" role="alert">글을 불러오지 못했습니다.</p>
			<p v-else role="status">글을 새로 불러오지 못해 이전 목록을 표시합니다.</p>
			<button
				ref="retryButton"
				class="ui-button"
				type="button"
				:aria-disabled="!!retryAttempt"
				@click="retryList"
			>{{ retryAttempt ? '다시 불러오는 중…' : '다시 시도' }}</button>
		</div>

		<div v-if="loading" class="post-grid" aria-hidden="true">
			<article v-for="index in PAGE_SIZE" :key="index" class="post-card post-card--skeleton">
				<div class="post-card__image ui-skeleton"></div>
				<div class="post-card__body home-skeleton-stack">
					<span class="ui-skeleton home-skeleton--post-category"></span>
					<span class="ui-skeleton home-skeleton--post-title"></span>
					<span class="ui-skeleton home-skeleton--post-meta"></span>
				</div>
			</article>
		</div>
		<div v-else-if="lastAvailablePage" class="post-list__empty">
			<p>현재 조건의 글은 {{ lastAvailablePage }}쪽까지 있습니다.</p>
			<RouterLink
				class="ui-button"
				:to="{ name: 'post-list', query: queryFor({ page: String(lastAvailablePage) }) }"
			>마지막 {{ lastAvailablePage }}쪽으로 가기</RouterLink>
		</div>
		<template v-else-if="!failed && posts.length === 0">
			<!--
				검색어 뒤에 조사를 붙이지 않는다. 와/과, 이/가 는 앞말 받침에 따라 달라지는데
				검색어는 사람이 치는 값이라 무엇이 올지 모른다. 붙이면 반드시 틀리는 경우가 생긴다
			-->
			<p class="post-list__empty">
				<template v-if="keyword">‘{{ keyword }}’ 검색 결과가 없습니다.</template>
				<template v-else>아직 글이 없습니다.</template>
			</p>

			<!-- 검색이 빈손일 때만. 막다른 길 대신 읽을거리를 준다 -->
			<section
				v-if="fallbackLoading || fallbackPosts.length > 0"
				class="post-list__fallback"
				:aria-busy="fallbackLoading"
			>
				<h2 class="post-list__fallback-title">대신 최근 글은 어떠세요</h2>
				<div v-if="fallbackLoading" class="post-grid" aria-hidden="true">
					<article
						v-for="index in FALLBACK_POST_SIZE"
						:key="index"
						class="post-card post-card--skeleton"
					>
						<div class="post-card__image ui-skeleton"></div>
						<div class="post-card__body home-skeleton-stack">
							<span class="ui-skeleton home-skeleton--post-category"></span>
							<span class="ui-skeleton home-skeleton--post-title"></span>
							<span class="ui-skeleton home-skeleton--post-meta"></span>
						</div>
					</article>
				</div>
				<div v-else class="post-grid">
					<RouterLink
						v-for="post in fallbackPosts"
						:key="post.id"
						class="post-card"
						:to="{ name: 'post-detail', params: { id: post.id } }"
					>
						<img
							class="post-card__image"
							:src="post.imageUrl"
							:alt="post.title"
							loading="lazy"
							decoding="async"
						/>
						<div class="post-card__body">
							<span class="post-card__category">{{ post.category }}</span>
							<h3 class="post-card__title">{{ post.title }}</h3>
							<div class="post-card__meta">
								<time>{{ post.publishedAt }}</time>
								<span>조회 {{ post.views }}</span>
							</div>
						</div>
						<ViewedPostBadge :post-id="post.id" />
					</RouterLink>
				</div>
			</section>
		</template>

		<section v-else-if="!failed" ref="resultGrid" class="post-grid" :aria-label="`${page}쪽 글 목록`" tabindex="-1">
			<RouterLink
				v-for="post in posts"
				:key="post.id"
				class="post-card"
				:to="{ name: 'post-detail', params: { id: post.id } }"
			>
				<img
					class="post-card__image"
					:src="post.imageUrl"
					:alt="post.title"
					loading="lazy"
					decoding="async"
				/>
				<div class="post-card__body">
					<span class="post-card__category">{{ post.category }}</span>
					<h2 class="post-card__title">
						<HighlightedText :text="post.title" :keyword="keyword" />
					</h2>
					<div class="post-card__meta">
						<time>{{ post.publishedAt }}</time>
						<span>조회 {{ post.views }}</span>
					</div>
				</div>
				<ViewedPostBadge :post-id="post.id" />
			</RouterLink>
		</section>

		<nav
			v-if="totalPages > 1 && !lastAvailablePage"
			class="post-pager"
			aria-label="페이지"
			@click.capture.exact="rememberKeyboardPage"
			@focusout="leavePageLink"
		>
			<!--
				앞 묶음으로는 그 묶음의 마지막 쪽으로 간다. 10쪽에서 11쪽으로 넘어왔다면
				돌아갈 곳도 10쪽이다 — 1쪽으로 보내면 읽던 자리를 잃는다
			-->
			<RouterLink
				v-if="hasPreviousBlock"
				class="post-pager__button"
				title="1쪽으로"
				:aria-current-value="null"
				:to="{ name: 'post-list', query: queryFor({ page: '1' }) }"
			>처음</RouterLink>
			<RouterLink
				v-if="hasPreviousBlock"
				class="post-pager__button"
				:aria-current-value="null"
				:to="{ name: 'post-list', query: queryFor({ page: String(blockStart - 1) }) }"
			>‹ 이전 {{ BLOCK_SIZE }}개</RouterLink>

			<RouterLink
				v-for="number in pageNumbers"
				:key="number"
				class="post-pager__number"
				:class="{ 'post-pager__number--active': number === page }"
				:aria-current-value="number === page ? 'page' : null"
				:to="{ name: 'post-list', query: queryFor({ page: String(number) }) }"
			>{{ number }}</RouterLink>

			<RouterLink
				v-if="hasNextBlock"
				class="post-pager__button"
				:aria-current-value="null"
				:to="{ name: 'post-list', query: queryFor({ page: String(blockEnd + 1) }) }"
			>다음 {{ BLOCK_SIZE }}개 ›</RouterLink>
			<RouterLink
				v-if="hasNextBlock"
				class="post-pager__button"
				:aria-current-value="null"
				:title="`${totalPages}쪽으로`"
				:to="{ name: 'post-list', query: queryFor({ page: String(totalPages) }) }"
			>끝</RouterLink>
		</nav>
	</main>
</template>
