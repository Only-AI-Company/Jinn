/**
 * The sites where an agent works under supervision, whatever it says it is doing.
 *
 * OpenAI's Operator and ChatGPT Atlas both put a class of site under "watch mode": on a bank, a mailbox or
 * a government portal the agent pauses for the person no matter how harmless the step looks. That is not
 * site knowledge — four kinds of site cover it — and it is not a new mechanism here: it is the second
 * redline (explicit approval) made stricter for the places where a mistake costs money, secrets or legal
 * standing.
 *
 * Matching is on the host name only, so it holds for every page of the site and needs no list of URLs.
 */

export type SensitiveSiteKind = "finance" | "email" | "government" | "social";

export const SENSITIVE_SITE_LABEL: Readonly<Record<SensitiveSiteKind, string>> = {
  finance: "银行或支付",
  email: "邮箱",
  government: "政务",
  social: "社交或私信",
};

/** Brands and words that put a host name in a kind, matched as whole labels inside the host. */
const FINANCE_LABELS = [
  "bank",
  "banking",
  "paypal",
  "stripe",
  "alipay",
  "wallet",
  "checkout",
  "visa",
  "mastercard",
  "unionpay",
  "icbc",
  "ccb",
  "abchina",
  "bankofchina",
  "boc",
  "cmbchina",
  "chase",
  "wellsfargo",
  "citi",
  "hsbc",
  "americanexpress",
  "wise",
  "revolut",
];

const EMAIL_HOSTS = [
  "gmail.com",
  "outlook.com",
  "outlook.office.com",
  "outlook.office365.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "proton.me",
  "protonmail.com",
  "icloud.com",
  "mail.qq.com",
  "mail.163.com",
  "mail.126.com",
  "mail.ru",
  "yahoo.com",
  "ymail.com",
];

const EMAIL_PREFIXES = ["mail.", "webmail.", "email.", "owa.", "roundcube.", "mailbox."];

const GOVERNMENT_SUFFIXES = [".gov", ".gov.cn", ".go.jp", ".gov.uk", ".gov.au", ".mil"];
const GOVERNMENT_GOB_PATTERN = /(?:^|\.)gob\.[a-z]{2,3}$/u;

const SOCIAL_HOSTS = [
  "x.com",
  "twitter.com",
  "instagram.com",
  "facebook.com",
  "messenger.com",
  "linkedin.com",
  "weibo.com",
  "threads.net",
  "tiktok.com",
  "reddit.com",
  "discord.com",
  "telegram.org",
  "web.telegram.org",
  "slack.com",
  "teams.microsoft.com",
];

function hostOf(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (!value) return "";
  try {
    const url = /^[a-z][a-z0-9+.-]*:\/\//u.test(value) ? new URL(value) : new URL(`https://${value}`);
    return url.hostname.replace(/^www\./u, "");
  } catch {
    return "";
  }
}

function hasWord(host: string, word: string): boolean {
  return host.split(".").includes(word);
}

/** A label that is or ends in "bank" is a bank ("bank", "mybank", "bankofchina"); "banknotes" is not. */
function looksLikeBank(label: string): boolean {
  return label === "bank" || label === "banking" || label.endsWith("bank") || label.endsWith("banking");
}

/** Which kind of sensitive site a host is, or null for an ordinary one. */
export function sensitiveSiteKindOf(raw: string): SensitiveSiteKind | null {
  const host = hostOf(raw);
  if (!host) return null;
  if (
    EMAIL_HOSTS.includes(host) ||
    EMAIL_HOSTS.some((known) => host.endsWith(`.${known}`)) ||
    EMAIL_PREFIXES.some((prefix) => host.startsWith(prefix))
  ) {
    return "email";
  }
  if (
    GOVERNMENT_SUFFIXES.some((suffix) => host === suffix.replace(/^\./u, "") || host.endsWith(suffix)) ||
    GOVERNMENT_GOB_PATTERN.test(host)
  ) {
    return "government";
  }
  if (SOCIAL_HOSTS.includes(host) || SOCIAL_HOSTS.some((known) => host.endsWith(`.${known}`))) return "social";
  if (host.endsWith(".bank")) return "finance";
  if (host.split(".").some(looksLikeBank)) return "finance";
  if (FINANCE_LABELS.some((label) => hasWord(host, label))) return "finance";
  return null;
}

/** What the person is shown while the agent works on such a site. */
export function watchModeText(kind: SensitiveSiteKind): string {
  return `值守中：${SENSITIVE_SITE_LABEL[kind]}站点，改动前都会先问`;
}
