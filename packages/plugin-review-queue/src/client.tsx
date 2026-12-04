import type { PullRequestCodeViewProps, UiPlugin } from "@t3tools/plugin-api/ui";
import { useId, useMemo, useState } from "react";

import { getReviewQueueCopy } from "./copy.ts";
import { reviewQueueIdentity } from "./identity.ts";
import styles from "./review-queue.module.css";

function ReviewQueue({
  children,
  files,
  hasMoreFiles,
  onRevealFile,
  reviewThreadsTruncated,
  locale,
}: PullRequestCodeViewProps) {
  const text = useMemo(() => getReviewQueueCopy(locale), [locale]);
  const titleId = useId();
  const [revealedFile, setRevealedFile] = useState<string | null>(null);
  const conversations: PullRequestCodeViewProps["files"][number][] = [];
  const unviewed: typeof conversations = [];
  let viewedStatusUnavailable = false;
  for (const file of files) {
    if (file.viewed === null) viewedStatusUnavailable = true;
    if (file.unresolvedThreads > 0) {
      conversations.push(file);
    } else if (file.viewed === false) {
      unviewed.push(file);
    }
  }
  unviewed.sort(
    (left, right) => right.additions + right.deletions - (left.additions + left.deletions),
  );
  const groups = [
    { title: text.conversationFiles, files: conversations },
    { title: text.unviewedFiles, files: unviewed },
  ].filter((group) => group.files.length > 0);

  return (
    <div className={styles.layout}>
      <section className={styles.panel} aria-labelledby={titleId} data-testid="review-queue">
        <header className={styles.header}>
          <h2 id={titleId} className={styles.title}>
            {text.title}
          </h2>
          {(hasMoreFiles || reviewThreadsTruncated) && (
            <p className={styles.note}>{text.incomplete}</p>
          )}
          {viewedStatusUnavailable && <p className={styles.note}>{text.viewedUnavailable}</p>}
        </header>
        {groups.map((group) => (
          <div className={styles.group} key={group.title}>
            <h3 className={styles.groupHeading}>
              {group.title} <span>{text.formatNumber(group.files.length)}</span>
            </h3>
            <ol className={styles.list}>
              {group.files.map((file) => (
                <li key={file.path}>
                  <button
                    aria-current={revealedFile === file.path || undefined}
                    className={styles.item}
                    onClick={() => {
                      setRevealedFile(file.path);
                      onRevealFile(file.path);
                    }}
                    type="button"
                  >
                    <span className={styles.path}>{file.path}</span>
                    {file.unresolvedThreads > 0 && (
                      <span className={styles.reason}>
                        {text.conversations(file.unresolvedThreads)}
                      </span>
                    )}
                    <span className={styles.changes}>
                      <span className={styles.additions}>+{text.formatNumber(file.additions)}</span>
                      <span className={styles.deletions}>−{text.formatNumber(file.deletions)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          </div>
        ))}
        {groups.length === 0 && (
          <p className={styles.note}>{files.length === 0 ? text.noFiles : text.nothingReported}</p>
        )}
      </section>
      <div className={styles.diff}>{children}</div>
    </div>
  );
}

export const uiPlugin = {
  ...reviewQueueIdentity,
  target: "web",
  contributions: [{ localId: "queue", kind: "pull-request.code-view", Component: ReviewQueue }],
} satisfies UiPlugin;
