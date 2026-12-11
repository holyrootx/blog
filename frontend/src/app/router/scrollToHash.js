import { cancelCommentTargetNavigation, requestCommentTargetNavigation } from './commentTargetNavigation';

// 댓글 해시는 대상 조회와 렌더 완료를 기다리고, 본문 해시는 아래의 DOM 대기를 쓴다.
/** 스티키 헤더에 가리지 않을 만큼. 본문 제목의 scroll-margin-top 과 같은 값이다 */
export const SCROLL_OFFSET = 88;

/** 본문 제목 등 일반 해시의 렌더 대기 한도. 댓글 조회에는 적용하지 않는다. */
const WAIT_LIMIT_MS = 2000;
let navigationGeneration = 0;
let pendingPostHeading = null;
let pendingHistoryRestore = null;
/** 기록 이동 뒤 늦은 복원을 멈추는 키. 화면을 스크롤하거나 초점을 옮기는 키만 사용자의 선택으로 본다 */
const SCROLL_OR_FOCUS_KEYS = new Set([
	'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Tab',
]);
const scrollMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';

export function scrollToHash(to, from, savedPosition) {
	const generation = ++navigationGeneration;
	pendingPostHeading?.abort();
	pendingHistoryRestore?.abort();
	cancelCommentTargetNavigation();
	const comment = to.name === 'post-detail' && /^[1-9]\d*$/.test(String(to.params.id))
		&& /^#comment-([1-9]\d*)$/.exec(to.hash);

	if (comment) {
		return requestCommentTargetNavigation(to.params.id, comment[1]).then((result) => {
			if (generation !== navigationGeneration || result === 'cancelled') {
				return false;
			}
			// 뒤로 가기에도 대상 스레드는 불러오되, 사용자가 보던 위치를 우선한다.
			if (savedPosition) {
				return savedPosition;
			}
			return { el: result === 'ready' ? to.hash : '#comments-title', top: SCROLL_OFFSET, behavior: scrollMotion() };
		});
	}

	// 뒤로 가기는 보던 자리로 돌려놓는 것이 맞다
	if (savedPosition) {
		return restoreSavedPosition(to, savedPosition, generation);
	}

	if (!to.hash) {
		return { top: 0 };
	}

	return resolveHashPosition(to, generation);
}

/**
 * 댓글과 방명록은 캐시하지 않아서, 돌아오면 그 목록은 고정 높이 스켈레톤부터 그린다.
 * 보던 자리가 목록이나 그 아래였다면 그 높이로는 같은 자리를 만들 수 없으니 첫 목록이 그려진 뒤 돌려놓는다.
 * 글 본문까지 다시 받는 경우(첫 진입, 캐시에서 밀려난 글)는 다루지 않고 전처럼 바로 돌려놓는다.
 */
function restoreSavedPosition(to, savedPosition, generation) {
	const skeleton = findListSkeleton(to);
	if (!skeleton || !needsLoadedList(skeleton, savedPosition.top)) {
		return savedPosition;
	}

	const controller = new AbortController();
	pendingHistoryRestore = controller;
	// 기다리는 사이 사용자가 먼저 움직이면 그 자리를 지킨다. scroll 은 듣지 않는다 — 짧아진 문서에 맞춰
	// 브라우저가 위치를 잘라 낼 때도 오는데, 그건 사용자가 고른 자리가 아니다. Shift 처럼 혼자 눌린 키는
	// 화면도 초점도 옮기지 않으므로 기다림을 이어 간다.
	const cancel = () => controller.abort();
	for (const event of ['wheel', 'touchmove', 'pointerdown']) {
		window.addEventListener(event, cancel, { capture: true, passive: true, signal: controller.signal });
	}
	window.addEventListener('keydown', (event) => {
		if (SCROLL_OR_FOCUS_KEYS.has(event.key)) {
			cancel();
		}
	}, { capture: true, passive: true, signal: controller.signal });

	// 빈 목록과 조회 실패도 스켈레톤을 걷어 내므로 기다림이 끝난다. 응답이 멈추면 사용자 입력이나 다음 이동이
	// 끝낸다 — 시간 한도를 두면 한도 뒤에 온 목록 앞에서 다시 잘린 자리에 서게 된다.
	return waitForRemoval(skeleton, controller.signal).then(() => {
		const isCurrent = generation === navigationGeneration && !controller.signal.aborted;
		controller.abort();
		if (pendingHistoryRestore === controller) {
			pendingHistoryRestore = null;
		}
		return isCurrent ? savedPosition : false;
	});
}

/**
 * 돌아온 화면에서 아직 받는 중인 목록의 스켈레톤.
 * 방명록 주소의 해시는 알림으로 열 때 화면이 적어 둔 표시라서, 기록으로 돌아온 독자에게는 보던 자리가 먼저다.
 */
function findListSkeleton(to) {
	if (to.name === 'post-detail') {
		return !to.hash && !document.querySelector('.post-article--skeleton')
			? document.querySelector('.comments__initial-skeleton') : null;
	}
	return to.name === 'guestbook' ? document.querySelector('.guestbook__skeleton') : null;
}

/** 보던 화면의 윗단이 목록 영역에 걸렸거나, 지금 높이로는 그 자리까지 내려갈 수 없는가 */
function needsLoadedList(skeleton, top) {
	const listTop = (skeleton.closest('.comments') ?? skeleton).getBoundingClientRect().top + window.scrollY;
	const maxTop = document.documentElement.scrollHeight - window.innerHeight;
	return top > maxTop || top + SCROLL_OFFSET > listTop;
}

function waitForRemoval(element, signal) {
	return new Promise(resolve => {
		const observer = new MutationObserver(() => {
			if (!element.isConnected) {
				finish();
			}
		});
		function finish() {
			observer.disconnect();
			signal.removeEventListener('abort', finish);
			resolve();
		}
		signal.addEventListener('abort', finish, { once: true });
		observer.observe(document.body, { childList: true, subtree: true });
	});
}

async function resolveHashPosition(to, generation) {
	const skeleton = to.name === 'post-detail' && /^#section-[1-9]\d*$/.test(to.hash)
		? document.querySelector('.post-article--skeleton') : null;
	const controller = skeleton ? new AbortController() : null;
	const isCurrent = () => generation === navigationGeneration && !controller?.signal.aborted;

	try {
		let found;
		if (skeleton) {
			pendingPostHeading = controller;
			// 첫 본문이 늦어도 절 링크는 유효하다. 사용자가 먼저 움직이면 그 위치를 지킨다.
			const cancel = () => controller.abort();
			for (const event of ['wheel', 'touchmove', 'scroll']) {
				window.addEventListener(event, cancel, { passive: true, signal: controller.signal });
			}
			await waitForArticle(skeleton, controller.signal);
			found = document.getElementById(to.hash.slice(1));
		} else {
			found = await waitForElement(to.hash);
		}
		if (!isCurrent()) {
			return false;
		}
		if (!found) {
			return { top: 0 };
		}

		// 첫 진입에서 글꼴이 바뀌면 제목 위치도 달라진다. 실제 배치가 정해진 뒤 잰다.
		await waitForFonts();
		if (!isCurrent()) {
			return false;
		}
		revealHeading(to.hash);
		return { el: to.hash, top: SCROLL_OFFSET, behavior: scrollMotion() };
	} finally {
		controller?.abort();
		if (pendingPostHeading === controller) {
			pendingPostHeading = null;
		}
	}
}

function waitForArticle(skeleton, signal) {
	return new Promise(resolve => {
		const observer = new MutationObserver(() => {
			if (!skeleton.isConnected) {
				finish();
			}
		});
		function finish() {
			observer.disconnect();
			signal.removeEventListener('abort', finish);
			resolve();
		}
		signal.addEventListener('abort', finish, { once: true });
		// 404나 조회 실패는 스켈레톤의 부모까지 교체한다.
		observer.observe(document.body, { childList: true, subtree: true });
	});
}

async function waitForFonts() {
	if (!document.fonts || document.fonts.status === 'loaded') {
		return;
	}
	let timer;
	try {
		// 글꼴 응답이 멈춰도 목차 이동까지 계속 기다리지는 않는다.
		await Promise.race([
			document.fonts.ready,
			new Promise(resolve => { timer = setTimeout(resolve, WAIT_LIMIT_MS); }),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function waitForElement(selector) {
	return new Promise((resolve) => {
		const deadline = Date.now() + WAIT_LIMIT_MS;

		const look = () => {
			if (document.querySelector(selector)) {
				resolve(true);
				return;
			}

			if (Date.now() > deadline) {
				resolve(false);
				return;
			}

			window.requestAnimationFrame(look);
		};

		look();
	});
}

// 기본 앵커 이동이 하던 접힌 본문 펼침을 라우터 이동에서도 유지한다.
function revealHeading(hash) {
	let parent = document.querySelector(hash)?.parentElement;
	while (parent) {
		if (parent.tagName === 'DETAILS') {
			parent.open = true;
		}
		parent = parent.parentElement;
	}
}
