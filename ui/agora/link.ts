import { openExternalUrl } from '../controls/externalLink';
import { toast } from '../store';
import { IN_APP } from '../url';

/** An Agora item's web link comes from the card, which is untrusted: only http(s) counts. */
export const webLink = (url?: string) => (url && /^https?:\/\//i.test(url) ? url : undefined);

/** Opens in the default browser (app) or a new tab (browser), as terminal links do. */
export function openAgoraLink(url: string) {
  if (!webLink(url)) return;
  if (IN_APP) void openExternalUrl(url).catch(() => toast(`Could not open link: ${url}`, undefined, 'bad'));
  else window.open(url, '_blank', 'noopener,noreferrer');
}
