import React, {type ReactNode, useEffect, useState} from 'react';
import styles from './holidayNotice.module.css';

const dismissalKey = 'caipe:holiday-notice-2026:dismissed';
const expiresAt = Date.parse('2027-01-05T00:00:00-06:00');

function HolidayNotice() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (Date.now() >= expiresAt) {
      return;
    }

    try {
      setVisible(window.localStorage.getItem(dismissalKey) !== 'true');
    } catch {
      setVisible(true);
    }
  }, []);

  function dismiss() {
    setVisible(false);
    try {
      window.localStorage.setItem(dismissalKey, 'true');
    } catch {
      // The notice can still be dismissed for this visit when storage is unavailable.
    }
  }

  if (!visible) {
    return null;
  }

  return (
    <article className={styles.notice} aria-labelledby="caipe-holiday-notice-title">
      <header className={styles.header}>
        <h2 id="caipe-holiday-notice-title">
          <span aria-hidden="true">🎄</span> Holiday schedule
        </h2>
        <button className={styles.close} type="button" onClick={dismiss} aria-label="Dismiss holiday notice">
          <span aria-hidden="true">×</span>
        </button>
      </header>
      <p>
        Many maintainers are away through <strong>Jan 4</strong>. From Dec 18 through Jan 4,
        we’ll monitor and patch urgent security issues only. Regular reviews will resume gradually.
      </p>
      <p className={styles.meetings}>
        <strong><span aria-hidden="true">📅</span> Community meetings</strong>
        Dec 21 and 28 are cancelled. Meetings resume Monday, Jan 4, 2027.
      </p>
      <footer className={styles.footnote}>
        For security questions, email caipe-security@googlegroups.com or report a vulnerability
        privately through the CAIPE repository’s Security tab on GitHub.
      </footer>
    </article>
  );
}

export default function Root({children}: {children: ReactNode}) {
  return (
    <>
      {children}
      <HolidayNotice />
    </>
  );
}
