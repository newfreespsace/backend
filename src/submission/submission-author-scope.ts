import { Brackets } from "typeorm";

import type { RegisteredContestSubmissionScope } from "@/contest/contest.service";

export function submissionAuthorScope(alias: string, authors: number[], contests?: RegisteredContestSubmissionScope) {
  const contestId = `${alias}.contestId`;
  const submitterId = `${alias}.submitterId`;
  return new Brackets(scope => {
    scope.where(
      new Brackets(own => {
        own.where(`${submitterId} IN (:...allowedSubmitterIds)`, { allowedSubmitterIds: authors });
        if (!contests) return;
        own.andWhere(
          new Brackets(resources => {
            resources.where(
              `(${contestId} IS NULL OR ${contestId} IN (SELECT id FROM contest WHERE groupIds IS NULL))`
            );
            if (contests.accessible.length) {
              resources.orWhere(
                `(${submitterId} = :scopeViewerId AND ${contestId} IN (:...visibleRegisteredContestIds))`,
                {
                  scopeViewerId: contests.userId,
                  visibleRegisteredContestIds: contests.accessible
                }
              );
            }
          })
        );
      })
    );
    if (contests?.monitored.length) {
      scope.orWhere(`${contestId} IN (:...monitoredContestIds)`, { monitoredContestIds: contests.monitored });
    }
  });
}
