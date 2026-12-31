package me.jsjlog.blog.post.service;

import java.time.LocalDateTime;
import java.time.Period;
import java.util.List;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import me.jsjlog.blog.history.domain.ContentHistory.Target;
import me.jsjlog.blog.history.repository.ContentHistoryRepository;
import me.jsjlog.blog.post.repository.CommentRepository;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

/**
 * 댓글 보관 기간 정리. 하루 한 번 돈다.
 *
 * 같은 기준 시각으로 두 가지를 한다.
 * 1. 댓글 원문: 댓글 삭제 또는 원글 영구 삭제부터 6개월 중 먼저 도래한 기한에 파기한다.
 *    그 댓글의 변경 기록도 함께 지운다. 원글을 영구 삭제해도 기존 댓글 파기 기한은 늦추지 않는다.
 * 2. 변경 기록: 기록된 시각부터 6개월이 지나면 지운다.
 *
 * 원문만 비우고 댓글 레코드는 남긴다. 답글이 부모를 잃지 않고, 신고·조치 기록도 어느 댓글
 * 것인지 남는다.
 *
 * 1에서 기록까지 같이 지우는 이유가 있다. 지운 뒤에 운영자가 가린 기록은 지운 시각보다 늦게
 * 생겨서, 기록 시각만 보고 지우면 원문 사본이 그만큼 더 남는다.
 *
 * 6개월은 개인정보 처리방침에 적은 서비스 기준이다. 법이 정한 기간이 아니다.
 * 월말에는 12월 31일에 6개월을 더하면 6월 30일이 되고, 다시 빼면 12월 30일이 된다.
 * 관리자 표시와 같이 각 원본 시각에 보관 기간을 더하고 그 기한을 넘긴 것만 파기한다.
 */
@Slf4j
@Component
@RequiredArgsConstructor
public class CommentRetention {

	public static final Period RETENTION = Period.ofMonths(6);

	private final CommentRepository commentRepository;
	private final ContentHistoryRepository historyRepository;

	/**
	 * 12월 30일 저녁의 신고 뒤 31일 새벽에 고쳤다면, 두 기한이 모두 6월 30일이 되어
	 * 수정 기록이 먼저 사라질 수 있다. 당일과 다음 날의 가장 이른 기한을 모두 확인한다.
	 */
	public static boolean historyMayHaveExpiredSince(LocalDateTime reportedAt, LocalDateTime now) {
		LocalDateTime nextMidnight = reportedAt.toLocalDate().plusDays(1).atStartOfDay();
		return reportedAt.plus(RETENTION).isBefore(now) || nextMidnight.plus(RETENTION).isBefore(now);
	}

	// 손님이 적은 새벽에 돈다
	@Transactional
	@Scheduled(cron = "${blog.retention.purge-cron:0 30 4 * * *}", zone = "Asia/Seoul")
	public void purgeExpired() {
		purgeExpired(LocalDateTime.now());
	}

	@Transactional
	public Result purgeExpired(LocalDateTime now) {
		long months = RETENTION.toTotalMonths();
		List<Long> purgedIds = List.of();
		List<Long> candidates = commentRepository.findExpiredDeletedIds(months, now);

		if (!candidates.isEmpty()) {
			commentRepository.purgeContent(candidates, months, now);
			purgedIds = commentRepository.findPurgedIn(candidates);
		}

		int histories = purgedIds.isEmpty() ? 0 : historyRepository.deleteByTargets(Target.COMMENT, purgedIds);
		histories += historyRepository.deleteExpired(months, now);

		if (!purgedIds.isEmpty() || histories > 0) {
			log.info("[보관 정리] 지운 댓글 원문 {}건, 변경 기록 {}건 파기", purgedIds.size(), histories);
		}

		return new Result(purgedIds.size(), histories);
	}

	public record Result(int purgedComments, int deletedHistories) {
	}
}
