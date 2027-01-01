export type AnalyticsChoice = 'allow' | 'deny';

export const preferenceKey = 'caipe-analytics-v1';
const preferenceLifetime = 180 * 24 * 60 * 60;

declare global {
  interface Window {
    dataLayer?: IArguments[];
    [key: `ga-disable-${string}`]: boolean | undefined;
  }
}

const deniedConsent = {
  analytics_storage: 'denied',
  ad_storage: 'denied',
  ad_user_data: 'denied',
  ad_personalization: 'denied',
};

let tagStarted = false;
let previousPage: string | undefined;

function pageContext(pathname: string) {
  const referrer = document.referrer ? new URL(document.referrer) : null;
  return {
    page_location: `${location.origin}${pathname}`,
    page_referrer: previousPage ?? referrer?.origin ?? '',
  };
}

export function readChoice(): AnalyticsChoice | null {
  try {
    const [choice, expiry] = (localStorage.getItem(preferenceKey) ?? '').split(':');
    if ((choice === 'allow' || choice === 'deny') && Number(expiry) > Date.now()) {
      return choice;
    }
  } catch {
    // Storage may be blocked. A missing choice keeps analytics off.
  }
  return null;
}

export function saveChoice(choice: AnalyticsChoice) {
  try {
    localStorage.setItem(preferenceKey, `${choice}:${Date.now() + preferenceLifetime * 1000}`);
  } catch {
    // The visitor's choice still applies to this page when storage is unavailable.
  }
}

function gtag(..._command: unknown[]) {
  window.dataLayer ??= [];
  window.dataLayer.push(arguments);
}

export function applyChoice(measurementId: string, choice: AnalyticsChoice | null) {
  const allowed = choice === 'allow';
  window[`ga-disable-${measurementId}`] = !allowed;

  if (!allowed) {
    if (tagStarted) {
      gtag('consent', 'update', deniedConsent);
    }
    previousPage = undefined;
    for (const name of ['_ga', `_ga_${measurementId.slice(2)}`]) {
      document.cookie = `${name}=; Max-Age=0; Path=/; Secure`;
      document.cookie = `${name}=; Max-Age=0; Path=/; Secure; Domain=${location.hostname}`;
    }
    return;
  }

  const grantedConsent = {...deniedConsent, analytics_storage: 'granted'};
  if (tagStarted) {
    gtag('consent', 'update', grantedConsent);
    return;
  }

  tagStarted = true;
  gtag('consent', 'default', deniedConsent);
  gtag('consent', 'update', grantedConsent);
  gtag('js', new Date());
  gtag('config', measurementId, {
    ...pageContext(location.pathname),
    send_page_view: false,
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
    cookie_expires: preferenceLifetime,
    cookie_update: false,
  });

  const script = document.createElement('script');
  script.async = true;
  script.setAttribute('fetchpriority', 'low');
  script.referrerPolicy = 'no-referrer';
  script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(measurementId)}`;
  document.head.append(script);
}

export function measurePage(measurementId: string, pathname: string) {
  if (window[`ga-disable-${measurementId}`]) {
    return;
  }

  const context = pageContext(pathname);
  if (context.page_location === previousPage) {
    return;
  }

  gtag('config', measurementId, {...context, update: true});
  gtag('event', 'page_view', {...context, send_to: measurementId});
  previousPage = context.page_location;
}
