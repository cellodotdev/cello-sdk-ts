/** The grammar of DNS-1123 labels: stage names, task names and namespaces. */
export const DNS_LABEL_PATTERN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
export const MAX_DNS_LABEL_LENGTH = 63;
export const MAX_DNS_SUBDOMAIN_LENGTH = 253;

export function isDnsLabel(text: string): boolean {
  return text.length <= MAX_DNS_LABEL_LENGTH && DNS_LABEL_PATTERN.test(text);
}

/** A DNS-1123 subdomain: dot-separated labels, each a DNS-1123 label, within 253 characters. */
export function isDnsSubdomain(text: string): boolean {
  return text.length <= MAX_DNS_SUBDOMAIN_LENGTH && text.split('.').every(isDnsLabel);
}
