import React, {useEffect, useId, useRef, useState} from 'react';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import {useLocation} from '@docusaurus/router';
import {
  applyChoice,
  measurePage,
  preferenceKey,
  readChoice,
  saveChoice,
  type AnalyticsChoice,
} from './analytics';
import styles from './styles.module.css';

export default function SiteAnalytics() {
  const {siteConfig} = useDocusaurusContext();
  const configuredId = siteConfig.customFields?.analyticsMeasurementId;
  const measurementId = typeof configuredId === 'string' ? configuredId : '';
  const {pathname} = useLocation();
  const [active, setActive] = useState(false);
  const [choice, setChoice] = useState<AnalyticsChoice | null>(null);
  const [editing, setEditing] = useState(false);
  const panelId = useId();
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const showPanel = choice === null || editing;

  useEffect(() => {
    if (!measurementId || window.location.origin !== siteConfig.url) {
      return;
    }

    function syncChoice() {
      const saved = readChoice();
      applyChoice(measurementId, saved);
      setChoice(saved);
    }

    function onStorage(event: StorageEvent) {
      if (event.key === preferenceKey || event.key === null) {
        syncChoice();
      }
    }

    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) {
        syncChoice();
      }
    }

    syncChoice();
    setActive(true);
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [measurementId, siteConfig.url]);

  useEffect(() => {
    if (active && choice === 'allow') {
      measurePage(measurementId, pathname);
    }
  }, [active, choice, measurementId, pathname]);

  useEffect(() => {
    if (editing) {
      heading.current?.focus();
    }
  }, [editing]);

  if (!active) {
    return null;
  }

  function choose(nextChoice: AnalyticsChoice) {
    applyChoice(measurementId, nextChoice);
    saveChoice(nextChoice);
    setChoice(nextChoice);
    setEditing(false);
    if (editing) {
      settingsButton.current?.focus();
    }
  }

  return (
    <>
      <button
        type="button"
        className={styles.settings}
        aria-controls={panelId}
        aria-expanded={showPanel}
        ref={settingsButton}
        onClick={() => {
          if (editing) {
            setEditing(false);
          } else if (showPanel) {
            heading.current?.focus();
          } else {
            setEditing(true);
          }
        }}>
        Cookie Settings
      </button>
      <section
        className={styles.panel}
        aria-labelledby={headingId}
        id={panelId}
        hidden={!showPanel}>
        <h2 id={headingId} ref={heading} tabIndex={-1}>Analytics cookies</h2>
        <p>
          With your permission, we use Google Analytics cookies to measure visits and
          improve this website. You can change your choice or withdraw consent at any time
          in Cookie Settings. See the <a href="https://lfprojects.org/cookie-policy/">Cookie Policy</a>.
        </p>
        <div className={styles.actions}>
          <button className="button button--secondary" type="button" onClick={() => choose('deny')}>
            Decline analytics
          </button>
          <button className="button button--secondary" type="button" onClick={() => choose('allow')}>
            Allow analytics
          </button>
          {editing && (
            <button className="button button--secondary" type="button" onClick={() => {
              setEditing(false);
              settingsButton.current?.focus();
            }}>
              Close
            </button>
          )}
        </div>
      </section>
    </>
  );
}
