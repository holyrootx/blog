import { cancelCommentTargetNavigation, requestCommentTargetNavigation } from './commentTargetNavigation';

// 댓글 해시는 대상 조회와 렌더 완료를 기다리고, 본문 해시는 아래의 DOM 대기를 쓴다.
/** 스티키 헤더에 가리지 않을 만큼. 본문 제목의 scroll-margin-top 과 같은 값이다 */
export const SCROLL_OFFSET = 88;

/** 본문 제목 등 일반 해시의 렌더 대기 한도. 댓글 조회에는 적용하지 않는다. */
const WAIT_LIMIT_MS = 2000;
let navigationGeneration = 0;
let pendingPostHeading = null;
const scrollMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';

export function scrollToHash(to, from, savedPosition) {
	const generation = ++navigationGeneration;
	pendingPostHeading?.abort();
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
		return savedPosition;
	}

	if (!to.hash) {
		return { top: 0 };
	}

	return resolveHashPosition(to, generation);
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
